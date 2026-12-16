// 모듈 `oauth` 의 HTTP 길(v0.68.0 · 마스터 #3123·#3125) — 메타데이터 · DCR · 동의 화면 · 토큰.
// ModuleHost.mount 가 이 모듈의 하위 문맥에 붙인다 — 꺼져 있으면 켜짐 검사가 404 module_off 로 막는다(application/x-www-form-urlencoded 받기도 이 하위 문맥 안에서만).
// 운영자 값(도메인·이름·주소)은 코드에 없다 — 공개 주소는 env BRAINSTORM_PUBLIC_ORIGIN(없으면 요청 Host) · redirect 허용 추가는 BRAINSTORM_OAUTH_REDIRECTS.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../../config.js';
import type { ModuleCtx } from '../../modules.js';
import { ANON_ACTOR, ApiError, SESSION_COOKIE } from '../../store.js';
import { DUET_ID, OAUTH_SCOPE, OAuthError, OAuthStore, type OAuthClient, type TokenSet } from './store.js';

type Json = Record<string, unknown>;

const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** 공개 주소 — env BRAINSTORM_PUBLIC_ORIGIN · 없으면 요청의 프로토콜(trustProxy 를 따른다) + Host */
export function publicOrigin(cfg: Config, req: FastifyRequest): string {
  if (cfg.publicOrigin) return cfg.publicOrigin;
  return `${req.protocol}://${req.headers.host ?? 'localhost'}`;
}

/** 발급자(issuer) = 공개 주소 + 기준 경로 */
export function issuerOf(cfg: Config, req: FastifyRequest): string {
  return publicOrigin(cfg, req) + (cfg.basePath ?? '');
}

/** /mcp 의 401 이 가리키는 보호 자원 메타데이터 주소 */
export function resourceMetadataUrl(cfg: Config, req: FastifyRequest): string {
  return `${issuerOf(cfg, req)}/.well-known/oauth-protected-resource`;
}

interface AuthzParams {
  response_type: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  state: string;
  scope: string;
  resource: string;
}
const PARAM_KEYS: (keyof AuthzParams)[] = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];

function pickParams(src: unknown): AuthzParams {
  const o = (src ?? {}) as Json;
  const out = {} as AuthzParams;
  for (const k of PARAM_KEYS) out[k] = typeof o[k] === 'string' ? (o[k] as string).slice(0, 2000) : '';
  return out;
}

/**
 * OAuth 길을 단다(모듈 routes). 기준 경로(BRAINSTORM_BASE_PATH)가 있으면 이 길들도 그 밑이다(rewriteUrl 이 접두를 걷는다).
 * 패스프레이즈 실패 잠금은 웹 로그인과 같은 계수기 — core 가 ctx.passLimit 로 넘긴다(src/passlimit.ts · 마스터 #3111).
 */
export function oauthRoutes(fastify: FastifyInstance, ctx: ModuleCtx): void {
  const { store, cfg, passLimit } = ctx;
  const os = new OAuthStore(store, cfg);
  const regHits = new Map<string, { n: number; until: number }>();

  const metaPR = (req: FastifyRequest) => {
    const iss = issuerOf(cfg, req);
    return { resource: `${iss}/mcp`, authorization_servers: [iss], bearer_methods_supported: ['header'], scopes_supported: [OAUTH_SCOPE], resource_name: 'brainStorm' };
  };
  const metaAS = (req: FastifyRequest) => {
    const iss = issuerOf(cfg, req);
    return {
      issuer: iss,
      authorization_endpoint: `${iss}/oauth/authorize`,
      token_endpoint: `${iss}/oauth/token`,
      registration_endpoint: `${iss}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [OAUTH_SCOPE],
      authorization_response_iss_parameter_supported: true,
    };
  };

  fastify.register(async (f) => {
    f.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
      try {
        done(null, Object.fromEntries(new URLSearchParams(body as string)));
      } catch (e) {
        done(e as Error, undefined);
      }
    });

    const oauthErr = (reply: FastifyReply, e: unknown) => {
      if (!(e instanceof OAuthError)) throw e;
      return reply.code(e.status).header('Cache-Control', 'no-store').send({ error: e.error, error_description: e.description });
    };

    // ── 메타데이터 ── RFC 9728 은 자원 경로를 붙인 꼴(/…/mcp)도 찾으므로 둘 다
    for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) f.get(p, async (req) => metaPR(req));
    for (const p of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp']) f.get(p, async (req) => metaAS(req));

    // ── DCR ──
    f.post('/oauth/register', async (req, reply) => {
      const ip = req.ip;
      const h = regHits.get(ip);
      const cur = h && h.until > Date.now() ? h : { n: 0, until: Date.now() + 3600_000 };
      if (cur.n >= 20) return reply.code(429).send({ error: 'too_many_requests', error_description: '등록은 한 시간에 20번까지' });
      cur.n++;
      regHits.set(ip, cur);
      try {
        const c = os.registerClient((req.body ?? {}) as Json, ip);
        return reply.code(201).header('Cache-Control', 'no-store').send({
          client_id: c.client_id,
          client_id_issued_at: Math.floor(c.created_at / 1000),
          client_name: c.client_name ?? undefined,
          redirect_uris: c.redirect_uris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
          scope: OAUTH_SCOPE,
        });
      } catch (e) {
        return oauthErr(reply, e);
      }
    });

    // ── 토큰 ──
    f.post('/oauth/token', async (req, reply) => {
      const b = (req.body ?? {}) as Json;
      try {
        let out: TokenSet;
        if (b.grant_type === 'authorization_code') out = os.exchangeCode(b);
        else if (b.grant_type === 'refresh_token') out = os.refresh(b);
        else throw new OAuthError(400, 'unsupported_grant_type', 'authorization_code · refresh_token 만');
        return reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache').send(out);
      } catch (e) {
        return oauthErr(reply, e);
      }
    });

    // ── 권한 요청(마스터 동의) ──
    type Checked = { ok: true; client: OAuthClient; p: AuthzParams } | { ok: false; status: number; page: string } | { ok: false; redirect: string };

    /** 클라이언트·redirect_uri 가 틀리면 돌려보내지 않고 화면에 오류(RFC 6749 4.1.2.1) · 그 밖은 redirect_uri 로 error */
    const check = (req: FastifyRequest, p: AuthzParams): Checked => {
      const client = os.getClient(p.client_id);
      if (!client) return { ok: false, status: 400, page: page('연결할 수 없음', '<p>등록되지 않은 클라이언트다(client_id).</p>') };
      if (!p.redirect_uri && client.redirect_uris.length === 1) p.redirect_uri = client.redirect_uris[0];
      if (!client.redirect_uris.includes(p.redirect_uri) || !os.allowedRedirects().includes(p.redirect_uri))
        return { ok: false, status: 400, page: page('연결할 수 없음', '<p>redirect_uri 가 등록된 값과 다르다.</p>') };
      const back = (error: string, description: string) => ({ ok: false as const, redirect: withQuery(p.redirect_uri, { error, error_description: description, state: p.state || undefined, iss: issuerOf(cfg, req) }) });
      if (p.response_type !== 'code') return back('unsupported_response_type', 'response_type=code 만');
      if (!p.code_challenge || p.code_challenge_method !== 'S256') return back('invalid_request', 'PKCE(code_challenge · S256) 필수');
      if (!/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge)) return back('invalid_request', 'code_challenge 꼴이 틀렸다');
      return { ok: true, client, p };
    };

    const masterFromCookie = (req: FastifyRequest) => {
      const c = req.cookies?.[SESSION_COOKIE];
      const pr = c ? store.resolveWebSession(c) : null;
      return pr && pr.participant.is_master ? pr : null;
    };

    const consent = (req: FastifyRequest, client: OAuthClient, p: AuthzParams, loggedIn: boolean, error = '') => {
      const hidden = PARAM_KEYS.map((k) => `<input type="hidden" name="${k}" value="${esc(p[k])}">`).join('\n      ');
      const redirectHost = (() => {
        try {
          return new URL(p.redirect_uri).host;
        } catch {
          return p.redirect_uri;
        }
      })();
      const pass = loggedIn
        ? '<p>마스터로 로그인돼 있다.</p>'
        : `<p><label>마스터 패스프레이즈<br><input type="password" name="passphrase" autocomplete="current-password" required autofocus></label></p>`;
      return page(
        'brainStorm 연결 허용',
        `${error ? `<p role="alert"><strong>${esc(error)}</strong></p>` : ''}
    <p><strong>${esc(client.client_name ?? client.client_id)}</strong> 이(가) brainStorm 에 <strong>에이전트 «${DUET_ID}»</strong> 로 붙으려 한다.</p>
    <ul>
      <li>${DUET_ID} 가 읽을 수 있는 방의 글을 읽고, 쓸 수 있는 방에 글을 쓴다 — 그 글은 에이전트 글이라 «지시»가 아니다.</li>
      <li>허용하면 ${esc(redirectHost)} 로 돌아간다. 연결은 관리 화면 «에이전트 연결»에서 언제든 폐기한다.</li>
    </ul>
    <form method="post" action="${esc(cfg.basePath ?? '')}/oauth/authorize">
      ${hidden}
      ${pass}
      <p><button type="submit" name="action" value="allow">${DUET_ID} 로 허용</button>
      <button type="submit" name="action" value="deny" formnovalidate>거절</button></p>
    </form>`,
      );
    };

    /** 이 응답이 redirect_uri 로 보낼 수 있게 CSP form-action 에 그 출처를 더한다(app.ts onSend 가 X-Form-Action 을 읽는다) */
    const allowFormTo = (reply: FastifyReply, uri: string) => {
      try {
        reply.header('X-Form-Action', new URL(uri).origin);
      } catch {}
      // 양식 POST 에 Origin 이 실리게(no-referrer 면 Origin: null → bad_origin · 마스터 #3140). same-origin 이라 claude.ai 로 가는 리다이렉트엔 Referer 가 안 간다
      reply.header('Referrer-Policy', 'same-origin');
    };

    f.get('/oauth/authorize', async (req, reply) => {
      const c = check(req, pickParams(req.query));
      if (!c.ok) return 'redirect' in c ? reply.redirect(c.redirect, 302) : reply.code(c.status).type('text/html; charset=utf-8').send(c.page);
      allowFormTo(reply, c.p.redirect_uri);
      return reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-store').send(consent(req, c.client, c.p, !!masterFromCookie(req)));
    });

    f.post('/oauth/authorize', async (req, reply) => {
      // CSRF: 이 화면에서 낸 양식만(Origin 이 허용 목록 또는 공개 주소)
      const o = req.headers.origin;
      if (!o || !(cfg.origins.includes(o) || o === publicOrigin(cfg, req))) throw new ApiError(403, 'bad_origin');
      const body = (req.body ?? {}) as Json;
      const c = check(req, pickParams(body));
      if (!c.ok) return 'redirect' in c ? reply.redirect(c.redirect, 302) : reply.code(c.status).type('text/html; charset=utf-8').send(c.page);
      const { client, p } = c;
      allowFormTo(reply, p.redirect_uri);
      const html = (status: number, error: string, loggedIn: boolean) =>
        reply.code(status).type('text/html; charset=utf-8').header('Cache-Control', 'no-store').send(consent(req, client, p, loggedIn, error));
      if (body.action === 'deny') {
        store.audit({ actor: masterFromCookie(req) ? { id: store.getMaster()!.id, kind: 'master' } : ANON_ACTOR, action: 'oauth.authorize', target_type: 'oauth_client', target_id: client.client_id, result: 'denied', reason: 'user_denied' });
        return reply.redirect(withQuery(p.redirect_uri, { error: 'access_denied', state: p.state || undefined, iss: issuerOf(cfg, req) }), 302);
      }
      if (body.action !== 'allow') return html(400, '허용 또는 거절을 눌러야 한다', !!masterFromCookie(req));
      let master = masterFromCookie(req)?.participant ?? null;
      if (!master) {
        // 쿠키가 없으면 그 자리의 패스프레이즈 — store.login 재사용(세션은 바로 지운다) · 실패 잠금은 웹 로그인과 같은 계수기(IP 당 10분에 합쳐 10번)
        const ip = req.ip;
        const loginDenied = (reason: string) =>
          store.audit({ actor: ANON_ACTOR, action: 'auth.login', target_type: 'participant', target_id: store.getMaster()?.id ?? null, result: 'denied', reason, after: { ip, via: 'oauth' }, group: true });
        if (passLimit.locked(ip)) {
          loginDenied('too_many_attempts');
          return html(429, '시도가 너무 많다 — 잠시 뒤에', false);
        }
        const pass = typeof body.passphrase === 'string' ? body.passphrase : '';
        const res = pass ? store.login(pass) : null;
        if (!res) {
          if (pass) passLimit.fail(ip);
          loginDenied(pass ? 'bad_passphrase' : 'no_session');
          return html(401, pass ? '패스프레이즈가 틀렸다' : '마스터 로그인이 필요하다', false);
        }
        passLimit.reset(ip);
        store.logout(res.sessionToken);
        store.audit({ actor: { id: res.participant.id, kind: 'master' }, action: 'auth.login', target_type: 'participant', target_id: res.participant.id, result: 'ok', after: { ip, via: 'oauth' } });
        master = res.participant;
      }
      let code: string;
      try {
        code = os.issueCode({ client, redirect_uri: p.redirect_uri, code_challenge: p.code_challenge, scope: p.scope || null, resource: p.resource || null }, { id: master.id, kind: 'master' });
      } catch (e) {
        if (!(e instanceof OAuthError)) throw e;
        return reply.redirect(withQuery(p.redirect_uri, { error: e.error, error_description: e.description, state: p.state || undefined, iss: issuerOf(cfg, req) }), 302);
      }
      return reply.redirect(withQuery(p.redirect_uri, { code, state: p.state || undefined, iss: issuerOf(cfg, req) }), 302);
    });
  });
}

function withQuery(uri: string, q: Record<string, string | undefined>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(q)) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

/** 글자만 있는 화면(CSP 가 인라인 스타일·스크립트를 막는다) */
function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>${esc(title)}</title>
</head>
<body>
  <main>
    <h1>${esc(title)}</h1>
    ${body}
  </main>
</body>
</html>
`;
}
