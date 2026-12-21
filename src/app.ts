// HTTP(REST가 원본) + WebSocket(«새 seq 있음» 알림만).
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { isLoopback, type Config } from './config.js';
import { openDb, type DB } from './db.js';
import { clientBundle, has, languages, normLang, t } from './i18n.js';
import { mcpOnly, mountMcp } from './mcp.js';
import { resourceMetadataUrl } from './modules/oauth/index.js';
import { PassLimiter } from './passlimit.js';
import { migrateModule, ModuleHost, ModuleOff, ModuleUnknown, readModuleUi, visibleRegistry, type BrainstormModule } from './modules.js';
import { questionsCore } from './questions/index.js';
import { SERVER_COMMIT, SERVER_VERSION } from './version.js';
import { ANON_ACTOR, ApiError, SESSION_COOKIE, Store, type NoticeEvent, type Principal } from './store.js';

const COOKIE = SESSION_COOKIE;
// 기준 경로(마스터 #2900) 밖·`/alice` 꼭 그 주소를 맡는 안쪽 길 — rewriteUrl 이 바꿔 넣는다(밖에서 이 이름으로 와도 접두가 없으면 OUTSIDE 로 간다)
const OUTSIDE = '/__bs_outside__';
const TO_BASE = '/__bs_to_base__';

/**
 * 기준 경로 걷기(마스터 #2900): `BASE/…` → `/…` · `BASE` 그 자체(`?` 포함) → TO_BASE(→ `BASE/` 로 308) · 그 밖 → OUTSIDE(404).
 * 글자 그대로 비교한다(대소문자·퍼센트 인코딩을 풀지 않는다) — 앞단 nginx 가 정규화한 주소만 들어오고, 다른 꼴은 밖으로 친다.
 */
export function stripBase(base: string, url: string): string {
  if (!base) return url;
  if (url.startsWith(base + '/')) return url.slice(base.length);
  if (url === base || url.startsWith(base + '?')) return TO_BASE + url.slice(base.length);
  return OUTSIDE;
}

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));
// dist/src/app.js → <root>/public
const PUBLIC_DIR = path.resolve(here, '..', '..', 'public');

const STATIC: Record<string, string> = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/app.js': 'app.js',
  '/i18n.js': 'i18n.js',
  '/runs.js': 'runs.js',
  '/admin.js': 'admin.js',
  '/claims.js': 'claims.js',
  '/questions.js': 'questions.js',
  '/style.css': 'style.css',
  '/fonts.css': 'fonts.css',
  '/manifest.webmanifest': 'manifest.webmanifest',
  '/sw.js': 'sw.js',
  '/icon.svg': 'icon.svg',
};
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

export interface App {
  fastify: FastifyInstance;
  store: Store;
  db: DB;
  cfg: Config;
  /** 살아 있는 모듈 집합 — 설치/제거(마스터 #2098) */
  modules: ModuleHost;
  /** 설정된 모든 주소에 바인드 */
  listen(): Promise<string[]>;
  close(): Promise<void>;
}

export async function buildApp(cfg: Config, opts: { logger?: boolean; registry?: BrainstormModule[] } = {}): Promise<App> {
  const db = openDb(cfg.dbPath);
  const store = new Store(db, cfg);
  // 모듈 설치 상태(마이그레이션 23 · 마스터 #2098): 행이 정답 · 없으면 env BRAINSTORM_MODULES
  // 보이는 모듈 = 공식 전부 + BRAINSTORM_CUSTOM_MODULES 가 허용한 커스텀(마스터 #3032) — 허용 밖 커스텀은 목록·설치·경로·화면 어디에도 없다
  const host = new ModuleHost(db, store, cfg.modules, opts.registry ?? visibleRegistry(cfg.customModules));

  // 한 Fastify 핸들러를 여러 http.Server 에 건다 (127.0.0.1 + LAN 주소 등)
  let handler: http.RequestListener | null = null;
  const BASE = cfg.basePath;
  const fastify = Fastify({
    // 기준 경로(마스터 #2900): 접두를 걷은 주소로 길을 찾는다 — 설정이 없으면 rewriteUrl 자체를 안 건다(지금과 똑같다)
    ...(BASE ? { rewriteUrl: (req: http.IncomingMessage) => stripBase(BASE, req.url ?? '/') } : {}),
    logger: opts.logger === false ? false : { level: cfg.logLevel },
    bodyLimit: cfg.httpBodyLimit,
    // 지정한 프록시에서 온 요청만 X-Forwarded-* 를 믿는다(proxy-addr — 오른쪽부터 믿는 주소를 걷어 낸 첫 주소가 req.ip). 비면 안 믿음
    trustProxy: cfg.trustedProxies.length ? cfg.trustedProxies : false,
    serverFactory: (h) => {
      handler = h;
      return http.createServer(h);
    },
  });
  await fastify.register(cookie);

  // 첨부 업로드는 바이트 그대로
  fastify.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: cfg.attachmentMaxBytes }, (_req, body, done) =>
    done(null, body),
  );

  const wsOrigins = cfg.origins.map((o) => o.replace(/^http/, 'ws'));
  fastify.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    // 동의 화면(oauth)은 same-origin 을 미리 단다 — no-referrer 면 브라우저가 양식 POST 의 Origin 을 «null» 로 보내 bad_origin 이 된다(마스터 #3140)
    if (!reply.getHeader('Referrer-Policy')) reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    if (reply.getHeader('X-Inline-CSP')) {
      // 첨부 그림 미리보기 — 페이지 정책 대신 아무것도 못 하는 sandbox
      reply.removeHeader('X-Inline-CSP');
      reply.header('Content-Security-Policy', "default-src 'none'; img-src 'self'; sandbox");
      return payload;
    }
    // OAuth 동의 화면(모듈 oauth · src/modules/oauth/routes.ts): 양식 제출 뒤 redirect_uri(claude.ai 등)로 돌려보낼 수 있게 그 출처 하나를 form-action 에 더한다
    const formTo = reply.getHeader('X-Form-Action');
    if (formTo) reply.removeHeader('X-Form-Action');
    const formAction = `form-action 'self'${typeof formTo === 'string' && /^https?:\/\/[A-Za-z0-9.:-]+$/.test(formTo) ? ` ${formTo}` : ''}`;
    reply.header(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' ${wsOrigins.join(' ')}; ` +
        `object-src 'none'; base-uri 'none'; frame-ancestors 'none'; ${formAction}`,
    );
    return payload;
  });

  // 오류 안내는 요청 언어로(마스터 #823): 화면은 X-BS-Lang 머리로 자기 언어를 알린다 · 없으면 서버 언어
  const reqLang = (req: FastifyRequest) => normLang(req.headers['x-bs-lang']) ?? store.lang();
  fastify.setErrorHandler((err: any, req, reply) => {
    if (err instanceof ModuleOff) return reply.code(404).send({ error: 'module_off', module: err.module });
    if (err instanceof ModuleUnknown) return reply.code(404).send({ error: 'unknown_module', module: err.module });
    if (err instanceof ApiError) {
      const lang = reqLang(req);
      // 키를 준 오류는 그 키로 · 문구 없이 코드만 준 오류는 `err.<code>` 가 사전에 있으면 그것으로 · 나머지는 원문 그대로
      const key = err.i18n?.key ?? (err.message === err.code ? `err.${err.code}` : null);
      const message = key && has(lang, key) ? t(lang, key, { ...err.extra, ...err.i18n?.vars }) : err.message;
      return reply.code(err.status).send({ error: err.code, message, ...err.extra });
    }
    if (err.statusCode === 413 || err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') return reply.code(413).send({ error: 'too_large' });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: 'bad_request', message: err.message });
    fastify.log.error({ err: { message: err.message, stack: err.stack } }, 'internal error');
    return reply.code(500).send({ error: 'internal' });
  });

  /**
   * 정적 파일에 기준 경로·앞단 로그인 표시를 넣는다(마스터 #2900) — 설정이 없으면 바이트 그대로(지금과 똑같다).
   * index.html: `<meta name="bs-base">`(+ 앞단 로그인이면 `bs-proxy-auth`) · `href="/`·`src="/` 에 접두 · CSP `base-uri 'none'` 이라 <base> 는 안 쓴다.
   * manifest: start_url·scope·id·아이콘 · css: `url(/` 에 접두. sw.js 는 그대로 — 제 scope 에서 접두를 읽는다
   */
  function withBase(file: string, buf: Buffer): Buffer {
    if (!BASE && !cfg.proxyAuth) return buf;
    let s = buf.toString('utf8');
    if (file === 'index.html') {
      const metas = `<meta name="bs-base" content="${BASE}">` + (cfg.proxyAuth ? '\n  <meta name="bs-proxy-auth" content="1">' : '');
      s = s.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n  ${metas}`);
      if (BASE) s = s.replace(/\b(href|src)="\/(?!\/)/g, `$1="${BASE}/`);
    } else if (file === 'manifest.webmanifest' && BASE) {
      const m = JSON.parse(s);
      m.id = m.start_url = m.scope = `${BASE}/`;
      for (const ic of m.icons ?? []) if (typeof ic.src === 'string' && ic.src.startsWith('/')) ic.src = BASE + ic.src;
      s = JSON.stringify(m, null, 2) + '\n';
    } else if (file.endsWith('.css') && BASE) {
      s = s.replace(/url\(\/(?!\/)/g, `url(${BASE}/`);
    } else return buf;
    return Buffer.from(s, 'utf8');
  }

  function isSecure(req: FastifyRequest) {
    if (cfg.secureCookie === 'always') return true;
    if (cfg.secureCookie === 'never') return false;
    return req.protocol === 'https';
  }

  function authenticate(req: FastifyRequest): Principal | null {
    const h = req.headers.authorization;
    if (h) {
      const m = /^Bearer\s+(\S+)$/i.exec(h);
      // 거절(폐기·만료·모르는 토큰)은 authenticateToken 이 감사에 남긴다
      return store.authenticateToken(m ? m[1] : '', 'rest');
    }
    const c = req.cookies[COOKIE];
    return c ? store.resolveWebSession(c) : null;
  }

  /** 쿠키 인증의 상태 변경 요청은 Origin 이 허용 목록이어야 한다 (CSRF 이중 방어) */
  function checkOrigin(req: FastifyRequest) {
    const o = req.headers.origin;
    if (!o || !cfg.origins.includes(o)) throw new ApiError(403, 'bad_origin');
  }

  /** 인증 · `allowMcp` 가 아니면 범위 `mcp` 토큰(OAuth 발급 · 마스터 #3111)을 403 으로 막는다 — 그 토큰은 /mcp 에서만 쓴다 */
  const authWith = (allowMcp: boolean) => async (req: FastifyRequest) => {
    const p = authenticate(req);
    if (!p) throw new ApiError(401, 'unauthenticated');
    if (!allowMcp && mcpOnly(p)) store.deny(p, new ApiError(403, 'mcp_scope_only', 'this token is for /mcp only'), { action: 'auth.token', target_type: 'credential', target_id: p.credentialId ?? null });
    if (p.via === 'cookie' && req.method !== 'GET' && req.method !== 'HEAD') checkOrigin(req);
    req.principal = p;
  };
  const auth = authWith(false);
  const authMcp = authWith(true);

  // ── 기준 경로 안쪽 길(마스터 #2900) ──
  if (BASE) {
    fastify.get(TO_BASE, async (req, reply) => {
      const q = req.url.slice(TO_BASE.length); // '' 또는 '?…'
      return reply.code(308).header('Location', `${BASE}/${q}`).send();
    });
    fastify.all(OUTSIDE, async (_req, reply) => reply.code(404).send({ error: 'not_found' }));
  }

  // 쿠키는 기준 경로 안에서만(마스터 #2900) — `/alice` 의 쿠키는 `/bob/` 에 안 실린다
  const COOKIE_PATH = BASE || '/';

  // ── 정적 파일 (고정 목록만) ──
  const staticCache = new Map<string, Buffer>();
  for (const [route, file] of Object.entries(STATIC)) {
    fastify.get(route, async (_req, reply) => {
      let buf = staticCache.get(file);
      if (!buf) {
        buf = withBase(file, fs.readFileSync(path.join(PUBLIC_DIR, file)));
        staticCache.set(file, buf);
      }
      reply.header('Content-Type', MIME[path.extname(file)] ?? 'application/octet-stream');
      reply.header('Cache-Control', file === 'sw.js' || file === 'index.html' ? 'no-cache' : 'max-age=300');
      return reply.send(buf);
    });
  }

  // 다이어그램 그리개(마스터 #2924): 빌드가 node_modules/mermaid 에서 public/vendor/ 로 복사한 것 — 있을 때만 길을 연다.
  //   화면이 다이어그램을 처음 만날 때만 받는다(셸 캐시에 안 넣음). 내용은 판마다 같아 하루 캐시
  const VENDOR = { '/vendor/mermaid.min.js': path.join(PUBLIC_DIR, 'vendor', 'mermaid.min.js') };
  for (const [route, file] of Object.entries(VENDOR)) {
    if (!fs.existsSync(file)) continue;
    let buf: Buffer | null = null;
    fastify.get(route, async (_req, reply) => {
      buf ??= fs.readFileSync(file);
      reply.header('Content-Type', MIME['.js']);
      reply.header('Cache-Control', 'max-age=86400');
      return reply.send(buf);
    });
  }

  // 글꼴(디자인 #782): public/fonts/<폴더>/<이름>.woff2 — 시작할 때 있는 파일만 길로 연다(목록 밖은 404). 이름이 내용 해시라 오래 캐시
  const FONTS_DIR = path.join(PUBLIC_DIR, 'fonts');
  const fontFiles = new Set<string>();
  if (fs.existsSync(FONTS_DIR))
    for (const d of fs.readdirSync(FONTS_DIR, { withFileTypes: true }))
      if (d.isDirectory() && /^[a-z]+$/.test(d.name))
        for (const f of fs.readdirSync(path.join(FONTS_DIR, d.name))) if (/^[A-Za-z0-9_-]+(\.[0-9]+)?\.woff2$/.test(f)) fontFiles.add(`${d.name}/${f}`);
  fastify.get<{ Params: { dir: string; file: string } }>('/fonts/:dir/:file', async (req, reply) => {
    const key = `${req.params.dir}/${req.params.file}`;
    if (!fontFiles.has(key)) throw new ApiError(404, 'not_found');
    reply.header('Content-Type', 'font/woff2');
    reply.header('Cache-Control', 'max-age=31536000, immutable');
    return reply.send(fs.readFileSync(path.join(FONTS_DIR, key)));
  });

  // 사전 묶음(마스터 #823): 모든 언어를 한 파일로 — 화면이 언어를 동기로 고른다(i18n.js 가 먼저 읽는다)
  const i18nBundle = clientBundle();
  fastify.get('/i18n-dict.js', async (_req, reply) => {
    reply.header('Content-Type', 'text/javascript; charset=utf-8');
    reply.header('Cache-Control', 'no-cache');
    return reply.send(i18nBundle);
  });


  // 모듈 화면 조각(v0.54.0 · 마스터 #2098 · docs/MODULES.md «모듈 만드는 법»): 설치된 모듈 것만 낸다 — 꺼지면 404 module_off.
  //   GET /modules/ → {modules:[매니페스트]}(설치된 것 · REGISTRY 순서) · GET /modules/<id>/ → 매니페스트 · GET /modules/<id>/<파일> → ui 폴더의 그 파일(목록 밖 404)
  //   늘 다시 확인(no-cache) — 설치/제거가 다시 띄우지 않고 먹어야 하고, 서비스 워커도 이 길은 네트워크 우선이다
  const modUi = new Map<string, NonNullable<ReturnType<typeof readModuleUi>>>();
  for (const m of host.registry) {
    const u = readModuleUi(m);
    if (u) modUi.set(m.id, u);
  }
  const modFileCache = new Map<string, Buffer>();
  fastify.get('/modules/', async (_req, reply) => {
    reply.header('Cache-Control', 'no-cache');
    return { modules: host.enabled().filter((id) => modUi.has(id)).map((id) => modUi.get(id)!.manifest) };
  });
  fastify.get<{ Params: { id: string } }>('/modules/:id/', async (req, reply) => {
    const u = modUi.get(req.params.id);
    if (!u) throw new ApiError(404, 'not_found');
    if (!host.isOn(req.params.id)) throw new ModuleOff(req.params.id);
    reply.header('Cache-Control', 'no-cache');
    return u.manifest;
  });
  fastify.get<{ Params: { id: string; file: string } }>('/modules/:id/:file', async (req, reply) => {
    const u = modUi.get(req.params.id);
    const p = u?.files.get(req.params.file);
    if (!u || !p) throw new ApiError(404, 'not_found');
    if (!host.isOn(req.params.id)) throw new ModuleOff(req.params.id);
    let buf = modFileCache.get(p);
    if (!buf) modFileCache.set(p, (buf = fs.readFileSync(p)));
    reply.header('Content-Type', MIME[path.extname(p)] ?? 'application/octet-stream');
    reply.header('Cache-Control', 'no-cache');
    return reply.send(buf);
  });

  fastify.get('/healthz', async () => {
    db.prepare('SELECT 1').get();
    return { ok: true, version: SERVER_VERSION, commit: SERVER_COMMIT, schema: db.pragma('user_version', { simple: true }), server_seq: store.serverSeq() };
  });

  // ── 인증 ──
  // 패스프레이즈 실패 잠금 — OAuth 동의 화면과 같은 계수기(src/passlimit.ts · 마스터 #3111)
  const passLimit = new PassLimiter();
  fastify.post('/api/auth/login', async (req, reply) => {
    checkOrigin(req);
    const ip = req.ip;
    // 로그인 거절은 감사에 남긴다(작업자 anonymous · 묶음). 패스프레이즈는 어디에도 안 남는다
    const loginDenied = (reason: string) =>
      store.audit({ actor: ANON_ACTOR, action: 'auth.login', target_type: 'participant', target_id: store.getMaster()?.id ?? null, result: 'denied', reason, after: { ip }, group: true });
    if (passLimit.locked(ip)) {
      loginDenied('too_many_attempts');
      throw new ApiError(429, 'too_many_attempts');
    }
    const body = (req.body ?? {}) as { passphrase?: unknown };
    const res = typeof body.passphrase === 'string' ? store.login(body.passphrase) : null;
    if (!res) {
      passLimit.fail(ip);
      loginDenied('bad_passphrase');
      throw new ApiError(401, 'bad_passphrase');
    }
    passLimit.reset(ip);
    store.audit({ actor: { id: res.participant.id, kind: 'master' }, action: 'auth.login', target_type: 'participant', target_id: res.participant.id, result: 'ok', after: { ip } });
    reply.setCookie(COOKIE, res.sessionToken, {
      httpOnly: true,
      sameSite: 'strict',
      secure: isSecure(req),
      path: COOKIE_PATH,
      expires: new Date(res.expiresAt),
    });
    return { participant: res.participant };
  });

  // 앞단 신원 머리 로그인(마스터 #2900 · 계정별 인스턴스): 앞단 nginx 가 Authentik 로 확인한 사람의 머리 값이 이 인스턴스 주인과 같을 때만
  // 마스터 웹 세션을 낸다. 믿는 출처 = 소켓 주소가 루프백이거나 BRAINSTORM_TRUSTED_PROXIES 에 정확히 있는 IP(X-Forwarded-For 는 안 본다).
  // Origin 검사는 패스프레이즈 로그인과 같다 — 남의 사이트가 이 길로 세션을 못 만든다
  fastify.post('/api/auth/proxy', async (req, reply) => {
    const pa = cfg.proxyAuth;
    if (!pa) throw new ApiError(404, 'proxy_auth_off');
    checkOrigin(req);
    const peer = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
    const raw = req.headers[pa.header];
    const got = typeof raw === 'string' ? raw : '';
    const denied = (reason: string) => {
      store.audit({ actor: ANON_ACTOR, action: 'auth.proxy', target_type: 'participant', target_id: store.getMaster()?.id ?? null, result: 'denied', reason, after: { ip: peer }, group: true });
      return new ApiError(403, 'proxy_auth_denied');
    };
    if (!(isLoopback(peer) || cfg.trustedProxies.includes(peer))) throw denied('untrusted_peer');
    if (!got || got !== pa.user) throw denied(got ? 'not_owner' : 'no_identity');
    const res = store.createProxySession();
    store.audit({ actor: { id: res.participant.id, kind: 'master' }, action: 'auth.proxy', target_type: 'participant', target_id: res.participant.id, result: 'ok', after: { ip: peer } });
    reply.setCookie(COOKIE, res.sessionToken, { httpOnly: true, sameSite: 'strict', secure: isSecure(req), path: COOKIE_PATH, expires: new Date(res.expiresAt) });
    return { participant: res.participant };
  });

  fastify.post('/api/auth/logout', async (req, reply) => {
    const c = req.cookies[COOKIE];
    if (c) {
      checkOrigin(req);
      store.logout(c);
    }
    reply.clearCookie(COOKIE, { path: COOKIE_PATH });
    return { ok: true };
  });

  fastify.get('/api/me', { preHandler: auth }, async (req) => ({
    participant: req.principal!.participant,
    via: req.principal!.via,
    on_call_only: cfg.onCallOnly,
    lang: store.lang(),
    langs: languages(),
    // 지금 켜진 선택 모듈 — 화면이 버튼을 고를 때 본다(설치/제거하면 WS 'modules' 뒤 다시 받는다)
    modules: host.enabled(),
    // 지금 돌고 있는 서버 판(마스터 #2269) — 화면이 처음 받은 판과 다시 연결 때 받은 판이 다르면 «새로 고침 필요»
    server_version: SERVER_VERSION,
    server_commit: SERVER_COMMIT,
  }));
  // 언어(마스터만 · #823): 화면 언어를 고르면 서버 언어도 같이 — 에이전트 규약·서버 안내가 따른다
  fastify.put<{ Body: { lang?: unknown } }>('/api/settings/lang', { preHandler: auth }, async (req) => store.setLang(req.principal!, req.body?.lang));
  fastify.get('/api/participants', { preHandler: auth }, async () => ({ participants: store.listParticipants(true) }));
  // 참여자 자기소개(A2A Agent Card 꼴 · 마이그레이션 24 · 마스터 #2297): { description?, skills? } — 마스터는 어느 에이전트든 · 에이전트는 자기 것만
  fastify.put<{ Params: { id: string }; Body: { description?: unknown; skills?: unknown } }>('/api/participants/:id/card', { preHandler: auth }, async (req) => ({
    participant: store.setParticipantCard(req.principal!, req.params.id, (req.body ?? {}) as { description?: unknown; skills?: unknown }),
  }));
  // 태그 등록부(마이그레이션 19 · 마스터 #1475·#1481): 목록은 누구나 · 만들기·고치기(이름·담당자·보관)는 마스터만 · 대표 에이전트 설정
  // 숨김·휴지통(마이그레이션 21): ?hidden=1 · ?trash=1 로 함께 받는다(기본은 살아 있는 것만)
  fastify.get<{ Querystring: { archived?: string; hidden?: string; trash?: string } }>('/api/tags', { preHandler: auth }, async (req) => ({
    tags: store.tags.list({ archived: req.query?.archived === '1', hidden: req.query?.hidden === '1', trash: req.query?.trash === '1' }),
    default_agent: store.tags.defaultAgent(),
  }));
  fastify.post<{ Body: { name?: unknown; owner_id?: unknown } }>('/api/tags', { preHandler: auth }, async (req, reply) =>
    reply.code(201).send({ tag: store.tags.create(req.principal!, req.body ?? {}) }),
  );
  fastify.patch<{ Params: { id: string }; Body: { name?: unknown; owner_id?: unknown; archived?: unknown; hidden?: unknown; kind?: unknown } }>('/api/tags/:id', { preHandler: auth }, async (req) => ({
    tag: store.tags.update(req.principal!, req.params.id, req.body ?? {}),
  }));
  // 태그 휴지통(마스터만 · 마이그레이션 21): 버리기 · 되살리기 · 영구 삭제(휴지통 것만 — 아니면 409 not_in_trash)
  fastify.post<{ Params: { id: string } }>('/api/tags/:id/trash', { preHandler: auth }, async (req) => ({ tag: store.tags.trash(req.principal!, req.params.id) }));
  fastify.post<{ Params: { id: string } }>('/api/tags/:id/restore', { preHandler: auth }, async (req) => ({ tag: store.tags.restore(req.principal!, req.params.id) }));
  fastify.delete<{ Params: { id: string } }>('/api/tags/:id', { preHandler: auth }, async (req) => store.tags.purge(req.principal!, req.params.id));
  // 태그 보기(사양 2.2): 이 태그가 든 글만 — 읽을 수 있는 스레드의 것 · 커서는 메시지 목록과 같은 꼴
  fastify.get<{ Params: { id: string }; Querystring: { after?: string; limit?: string } }>('/api/tags/:id/messages', { preHandler: auth }, async (req) =>
    store.tags.view(req.principal!, req.params.id, Number(req.query?.after ?? 0) || 0, Number(req.query?.limit ?? 200) || 200),
  );
  fastify.put<{ Body: { default_agent?: unknown } }>('/api/settings/default-agent', { preHandler: auth }, async (req) =>
    store.tags.setDefaultAgent(req.principal!, req.body?.default_agent ?? null),
  );
  // 에이전트 연결 상태(마스터만) — 이름·마지막 접속·토큰 개수만. 토큰 값·해시는 내지 않는다
  fastify.get('/api/agents', { preHandler: auth }, async (req) => ({ agents: store.listAgents(req.principal!) }));
  // 에이전트별 모델(마스터만 · 2026-11-04) — { model: "opus" | null } · 다음 호출부터 claim.model 로 어댑터에 실린다
  fastify.put<{ Params: { id: string }; Body: { model?: unknown } }>('/api/agents/:id/model', { preHandler: auth }, async (req) =>
    store.setAgentModel(req.principal!, req.params.id, req.body?.model ?? null),
  );
  // 벤더별 기본 모델(마스터만 · #3368) — { model: null | "@recommended" | "이름" } · 에이전트별 모델이 없는 에이전트에 실린다. 목록은 /api/connections 의 vendor_models
  fastify.put<{ Params: { vendor: string }; Body: { model?: unknown } }>('/api/settings/vendor-models/:vendor', { preHandler: auth }, async (req) => ({
    vendor_model: store.setVendorModel(req.principal!, req.params.vendor, req.body?.model ?? null),
  }));
  // ── 에이전트 연결(기획서 2.1 → «에이전트 연결 상태», 마스터 결정 1·2) · 감사 기록(정책 9) ──
  // 토큰 발급은 화면에 없다(CT 안 CLI → 600 파일). 화면은 조회·폐기만
  fastify.get('/api/connections', { preHandler: auth }, async (req) => store.listConnections(req.principal!));
  fastify.post<{ Params: { id: string } }>('/api/credentials/:id/revoke', { preHandler: auth }, async (req) =>
    store.revokeCredential(req.principal!, req.params.id),
  );
  fastify.get<{ Querystring: Record<string, string> }>('/api/audit', { preHandler: auth }, async (req) => store.listAudit(req.principal!, req.query));

  // ── 스레드 · 메시지 ──
  type P = { Params: { id: string; seq?: string } };
  fastify.get('/api/threads', { preHandler: auth }, async (req) => ({ threads: store.listThreads(req.principal!) }));
  fastify.post('/api/threads', { preHandler: auth }, async (req, reply) => {
    const r = store.createThread(req.principal!, (req.body ?? {}) as any);
    return reply.code(r.duplicate ? 200 : 201).send(r);
  });
  fastify.get<P>('/api/threads/:id', { preHandler: auth }, async (req) => store.getThread(req.principal!, req.params.id));
  fastify.get<{ Params: { id: string } }>('/api/participants/:id/memberships', { preHandler: auth }, async (req) => store.listMemberships(req.principal!, req.params.id));
  fastify.post<P>('/api/threads/:id/members', { preHandler: auth }, async (req) =>
    store.setMember(req.principal!, req.params.id, (req.body ?? {}) as any),
  );
  fastify.post<P>('/api/threads/:id/fork', { preHandler: auth }, async (req, reply) => {
    const r = store.forkThread(req.principal!, req.params.id, (req.body ?? {}) as any);
    return reply.code(r.duplicate ? 200 : 201).send(r);
  });
  // 글 번호로 찾기(마스터 #1537): 본문의 «#1533» 링크가 그 글의 대화를 묻는다
  fastify.get<{ Params: { seq: string } }>('/api/messages/:seq', { preHandler: auth }, async (req) => store.locateMessage(req.principal!, req.params.seq));
  // ?after=N — 커서 뒤로(기본) · ?tail=1 — 맨 끝 limit 개 · ?before=N — N 보다 옛 글 limit 개(위로 굴릴 때 · 마스터 #1732). 셋 다 글은 seq 오름차순
  fastify.get<P & { Querystring: { after?: string; limit?: string; before?: string; tail?: string } }>('/api/threads/:id/messages', { preHandler: auth }, async (req) => {
    const q = req.query;
    const limit = Number(q.limit ?? 200) || 200;
    if (q.before !== undefined) {
      const b = Number(q.before);
      if (!Number.isInteger(b) || b < 1) throw new ApiError(400, 'bad_request', 'before must be a positive integer');
      return store.listMessages(req.principal!, req.params.id, 0, limit, { before: b });
    }
    if (q.tail === '1') return store.listMessages(req.principal!, req.params.id, 0, limit, { before: null });
    return store.listMessages(req.principal!, req.params.id, Number(q.after ?? 0) || 0, limit);
  });
  fastify.get<P>('/api/threads/:id/context', { preHandler: auth }, async (req) => ({
    messages: store.getContext(req.principal!, req.params.id),
  }));
  fastify.post<P>('/api/threads/:id/messages', { preHandler: auth }, async (req, reply) => {
    const r = store.postMessage(req.principal!, req.params.id, (req.body ?? {}) as any);
    return reply.code(r.duplicate ? 200 : 201).send(r);
  });
  // 끌어오기(마스터만) — 에이전트 끝줄 «← …»로 청한 맥락을 그 에이전트에게. 새 메시지 없이 배달 하나(원문 사본)
  const seqOf = (v: string) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) throw new ApiError(400, 'bad_request', 'seq');
    return n;
  };
  fastify.get<{ Params: { id: string; seq: string } }>('/api/threads/:id/messages/:seq/pull', { preHandler: auth }, async (req) =>
    store.pullPreview(req.principal!, req.params.id, seqOf(req.params.seq)),
  );
  fastify.post<{ Params: { id: string; seq: string } }>('/api/threads/:id/messages/:seq/pull', { preHandler: auth }, async (req) =>
    store.pullContext(req.principal!, req.params.id, seqOf(req.params.seq)),
  );
  // 수동 전달(마스터만) — 에이전트 글을 다른 에이전트 한 명에게. 새 메시지 없이 배달 하나
  fastify.post<{ Params: { id: string; seq: string }; Body: { recipient?: unknown; note?: unknown } }>('/api/threads/:id/messages/:seq/forward', { preHandler: auth }, async (req) => {
    const seq = Number(req.params.seq);
    if (!Number.isInteger(seq) || seq < 1) throw new ApiError(400, 'bad_request', 'seq');
    return store.forwardMessage(req.principal!, req.params.id, seq, (req.body ?? {}) as any);
  });
  // 요청 창구(마스터 #352): 보류된 요청 목록·확인 · 허용 짝 조회(바꾸기는 CLI)
  // 선택 모듈(마스터 #1193 · docs/MODULES.md): 켠 것만 붙는다 — 대면(face) 경로는 src/modules/face
  // 질문함은 core(마스터 #1873) — 설정과 무관하게 늘 붙는다(장부는 옛 모듈 이름 'questions' 그대로라 옛 DB 도 다시 안 만든다)
  migrateModule(db, questionsCore);
  questionsCore.attach?.(store);
  questionsCore.routes?.(fastify, { db, cfg, store, auth, passLimit });
  // 모듈 경로는 늘 붙고 꺼져 있으면 404 module_off(마스터 #2098) — 설치/제거가 다시 띄우지 않고 바로 먹는다
  host.mount(fastify, { db, cfg, store, auth, passLimit });
  host.onChange((ids) => store.emit({ notice: { t: 'modules', modules: ids }, threadId: null }));
  // 모듈 관리(마스터만 · 감사 module.install / module.uninstall): 매니페스트 + 설치 여부 · 제거해도 데이터는 남는다
  fastify.get('/api/modules', { preHandler: auth }, async (req) => {
    store.requireMaster(req.principal!, 'modules.view');
    return { modules: host.list() };
  });
  for (const op of ['install', 'uninstall'] as const)
    fastify.post<{ Params: { id: string } }>(`/api/modules/:id/${op}`, { preHandler: auth }, async (req) => {
      const pr = req.principal!;
      const id = req.params.id;
      store.requireMaster(pr, `module.${op}`, { target_type: 'module', target_id: id });
      const was = host.isOn(id);
      const r = host.set(id, op === 'install', pr.actor?.id ?? pr.participant.id);
      store.audit({
        actor: store.actorOf(pr),
        action: `module.${op}`,
        result: r.changed ? 'ok' : 'noop',
        target_type: 'module',
        target_id: id,
        before: { installed: was },
        after: { installed: r.module.installed, version: r.module.version },
      });
      return { ok: true, changed: r.changed, module: r.module, modules: host.enabled() };
    });
  // 관리 CLI(modules install|uninstall)가 DB 행을 바꾸면 몇 초 안에 따른다
  const moduleSync = setInterval(() => {
    try {
      host.sync();
    } catch (e) {
      fastify.log.error({ err: { message: (e as Error).message } }, 'module sync');
    }
  }, 5000);
  moduleSync.unref?.();
  // MCP 문(마스터 #1865) — 에이전트 토큰으로 brainStorm 도구를 부른다 · 도구 목록은 지금 켜진 모듈을 따른다(src/mcp.ts)
  // MCP OAuth(모듈 oauth · docs/OAUTH.md) — 켜져 있을 때만 /mcp 의 401 이 메타데이터 주소를 알리고 OAuth 토큰을 받는다(mountMcp 가 modules() 로 본다)
  mountMcp(fastify, store, authMcp, () => host.enabled(), (req) => resourceMetadataUrl(cfg, req));
  fastify.get<P>('/api/threads/:id/runs', { preHandler: auth }, async (req) => ({ runs: store.listRuns(req.principal!, req.params.id) }));
  fastify.get<P>('/api/threads/:id/deliveries', { preHandler: auth }, async (req) => ({
    deliveries: store.listDeliveries(req.principal!, req.params.id),
  }));
  fastify.post<P>('/api/threads/:id/stop', { preHandler: auth }, async (req) =>
    store.stopThread(req.principal!, req.params.id, ((req.body ?? {}) as any).mode),
  );
  fastify.post<P>('/api/threads/:id/resume', { preHandler: auth }, async (req) => store.resumeThread(req.principal!, req.params.id));
  // 스레드 정리(마스터만): 보관·숨김·휴지통과 되돌리기 — 아래 분기까지 묶어 걸린다
  fastify.post<P & { Body: { action?: unknown } }>('/api/threads/:id/state', { preHandler: auth }, async (req) =>
    store.setThreadState(req.principal!, req.params.id, (req.body ?? {}).action),
  );
  // 이름 바꾸기(마스터만)
  fastify.post<P & { Body: { title?: unknown } }>('/api/threads/:id/rename', { preHandler: auth }, async (req) =>
    store.renameThread(req.principal!, req.params.id, (req.body ?? {}).title),
  );
  // 고정 태그(마스터만 · 마이그레이션 22 · #1937): { tag_id: "<주제 태그 id>" | null }
  fastify.post<P & { Body: { tag_id?: unknown } }>('/api/threads/:id/pin-tag', { preHandler: auth }, async (req) =>
    store.pinThreadTag(req.principal!, req.params.id, (req.body ?? {}).tag_id ?? null),
  );
  // 영구 삭제(마스터만): 휴지통 + 아래 분기도 휴지통 + confirm = 제목
  fastify.post<P & { Body: { confirm?: unknown } }>('/api/threads/:id/purge', { preHandler: auth }, async (req) =>
    store.purgeThread(req.principal!, req.params.id, (req.body ?? {}).confirm),
  );
  fastify.post<P>('/api/threads/:id/sessions/rotate', { preHandler: auth }, async (req) => ({
    session: store.rotateSession(req.principal!, req.params.id, (req.body ?? {}) as any),
  }));
  // ── 실행 목록·상세·취소 (정책 1: 요청 → 어댑터 확인 / 무응답 제한 → unknown) ──
  fastify.get<{ Querystring: { state?: string; agent?: string; thread?: string; since?: string; limit?: string } }>(
    '/api/runs',
    { preHandler: auth },
    async (req) => store.listRunsAll(req.principal!, req.query),
  );
  fastify.get<{ Params: { id: string } }>('/api/runs/:id', { preHandler: auth }, async (req) => store.getRunDetail(req.principal!, req.params.id));
  fastify.post<{ Params: { id: string } }>('/api/runs/:id/refresh', { preHandler: auth }, async (req) =>
    store.refreshRun(req.principal!, req.params.id),
  );
  fastify.post<{ Params: { id: string } }>('/api/runs/:id/cancel', { preHandler: auth }, async (req) =>
    store.cancelRun(req.principal!, req.params.id),
  );
  fastify.post<{ Params: { id: string } }>('/api/deliveries/:id/cancel', { preHandler: auth }, async (req) =>
    store.cancelDelivery(req.principal!, req.params.id),
  );

  // ── 첨부 ──
  fastify.post<P & { Querystring: { name?: string } }>(
    '/api/threads/:id/messages/:seq/attachments',
    { preHandler: auth, bodyLimit: cfg.attachmentMaxBytes },
    async (req, reply) => {
      if (!Buffer.isBuffer(req.body)) throw new ApiError(415, 'octet_stream_required');
      const a = store.addAttachment(req.principal!, req.params.id, Number(req.params.seq), String(req.query.name ?? 'file'), req.body);
      return reply.code(201).send({ attachment: a });
    },
  );
  // 먼저 올리고(업로드) 메시지를 쓸 때 attachments: [id…] 로 묶는다
  fastify.post<{ Querystring: { name?: string } }>('/api/uploads', { preHandler: auth, bodyLimit: cfg.attachmentMaxBytes }, async (req, reply) => {
    if (!Buffer.isBuffer(req.body)) throw new ApiError(415, 'octet_stream_required');
    return reply.code(201).send({ upload: store.addUpload(req.principal!, String(req.query.name ?? 'file'), req.body) });
  });
  fastify.delete<{ Params: { id: string } }>('/api/uploads/:id', { preHandler: auth }, async (req) => store.deleteUpload(req.principal!, req.params.id));
  fastify.get<{ Params: { id: string }; Querystring: { inline?: string } }>('/api/attachments/:id', { preHandler: auth }, async (req, reply) => {
    const a = store.getAttachment(req.principal!, req.params.id);
    if (req.query.inline === '1' && a.kind === 'image') {
      // 미리보기: 서버가 내용으로 확인한 래스터 그림만(PNG·JPEG·GIF·WebP) 제 형식으로. 문서로 열려도 아무것도 못 하게 sandbox
      reply.header('Content-Type', a.mime);
      reply.header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(a.name)}`);
      reply.header('Cache-Control', 'private, max-age=86400');
      reply.header('X-Inline-CSP', '1');
      return reply.send(fs.createReadStream(a.fullPath));
    }
    // 그 밖은 브라우저가 실행하지 못하게: 항상 내려받기 + 일반 바이트
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(a.name)}`);
    return reply.send(fs.createReadStream(a.fullPath));
  });

  // ── 어댑터 ──
  fastify.post('/api/adapter/claim', { preHandler: auth }, async (req) => ({
    claim: store.claim(req.principal!, (req.body ?? {}) as any),
  }));
  fastify.post<{ Params: { id: string } }>('/api/adapter/deliveries/:id/ack', { preHandler: auth }, async (req) =>
    store.ackDelivery(req.principal!, req.params.id, (req.body ?? {}) as any),
  );
  fastify.post<{ Params: { id: string } }>('/api/adapter/runs/:id/start', { preHandler: auth }, async (req) =>
    store.startRun(req.principal!, req.params.id, (req.body ?? {}) as any),
  );
  fastify.post<{ Params: { id: string } }>('/api/adapter/runs/:id/heartbeat', { preHandler: auth }, async (req) =>
    store.heartbeat(req.principal!, req.params.id, (req.body ?? {}) as any),
  );
  fastify.post<{ Params: { id: string } }>('/api/adapter/runs/:id/complete', { preHandler: auth }, async (req) =>
    store.completeRun(req.principal!, req.params.id, (req.body ?? {}) as any),
  );
  fastify.post<{ Params: { id: string } }>('/api/adapter/runs/:id/fail', { preHandler: auth }, async (req) =>
    store.failRun(req.principal!, req.params.id, (req.body ?? {}) as any),
  );
  // 어댑터의 중단 확인 — heartbeat 가 cancel 을 준 뒤 실행을 멈췄으면 부른다
  fastify.post<{ Params: { id: string } }>('/api/adapter/runs/:id/cancelled', { preHandler: auth }, async (req) =>
    store.ackCancel(req.principal!, req.params.id, (req.body ?? {}) as any),
  );

  // ── WebSocket: 알림만 ──
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  interface Conn {
    ws: WebSocket;
    principal: Principal;
    cookieToken?: string;
  }
  const conns = new Set<Conn>();

  store.events.on('notice', (e: NoticeEvent) => {
    const data = JSON.stringify(e.notice);
    for (const c of conns) {
      const pid = c.principal.participant.id;
      if (e.only && e.only !== pid) continue;
      // read_all(사서 토큰)은 멤버가 아니어도 알림을 받는다 — baalda 실시간 사본(마스터 #289·#291)
      if (e.threadId !== null && !store.canRead(pid, e.threadId) && !(store.readAll(c.principal) && !e.only)) continue;
      if (c.ws.readyState === c.ws.OPEN) c.ws.send(data);
    }
  });

  function handleUpgrade(req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) {
    const reject = (code: number, msg: string) => {
      socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname !== `${BASE}/ws`) return reject(404, 'Not Found');
      const origin = req.headers.origin;
      let principal: Principal | null = null;
      let cookieToken: string | undefined;
      const authz = req.headers.authorization;
      if (authz) {
        const m = /^Bearer\s+(\S+)$/i.exec(authz);
        principal = store.authenticateToken(m ? m[1] : '', 'ws');
        // 범위 mcp 토큰(OAuth)은 /mcp 만(마스터 #3111)
        if (principal && mcpOnly(principal)) {
          store.audit({ actor: { id: principal.participant.id, kind: 'agent' }, action: 'auth.token', target_type: 'credential', target_id: principal.credentialId ?? null, result: 'denied', reason: 'mcp_scope_only', after: { via: 'ws' }, group: true });
          return reject(403, 'Forbidden');
        }
        // 토큰 연결도 Origin 을 보냈다면 허용 목록이어야 한다
        if (origin && !cfg.origins.includes(origin)) return reject(403, 'Forbidden');
      } else {
        // 브라우저(쿠키) 연결은 Origin 필수
        if (!origin || !cfg.origins.includes(origin)) return reject(403, 'Forbidden');
        const cookies = fastify.parseCookie(req.headers.cookie ?? '');
        cookieToken = cookies[COOKIE];
        principal = cookieToken ? store.resolveWebSession(cookieToken) : null;
      }
      if (!principal) return reject(401, 'Unauthorized');
      const p = principal;
      wss.handleUpgrade(req, socket, head, (ws) => {
        const conn: Conn = { ws, principal: p, cookieToken };
        conns.add(conn);
        ws.on('close', () => conns.delete(conn));
        ws.on('error', () => conns.delete(conn));
        ws.on('message', (raw) => {
          // 클라이언트 → 서버는 ping 만 받는다
          if (raw.toString() === '{"t":"ping"}') ws.send('{"t":"pong"}');
        });
        ws.send(JSON.stringify({ t: 'hello', participant: p.participant.id, server_seq: store.serverSeq() }));
      });
    } catch {
      reject(400, 'Bad Request');
    }
  }

  // 폐기·만료된 자격 증명을 쥔 연결은 끊는다
  const revalidate = setInterval(() => {
    for (const c of conns) {
      const ok = c.principal.via === 'token' ? store.credentialStillValid(c.principal.credentialId!) : store.webSessionStillValid(c.cookieToken!);
      if (!ok) c.ws.close(4401, 'credential revoked');
    }
  }, cfg.wsRevalidateMs);
  const sweeper = setInterval(() => {
    try {
      store.sweep();
    } catch (err) {
      fastify.log.error({ err: (err as Error).message }, 'sweep failed');
    }
  }, cfg.sweepIntervalMs);
  revalidate.unref();
  sweeper.unref();

  await fastify.ready();
  const servers: http.Server[] = [fastify.server];
  fastify.server.on('upgrade', handleUpgrade);

  return {
    fastify,
    store,
    db,
    cfg,
    modules: host,
    async listen() {
      const addrs: string[] = [];
      for (let i = 0; i < cfg.listen.length; i++) {
        const { host, port } = cfg.listen[i];
        let srv: http.Server;
        if (i === 0) srv = fastify.server;
        else {
          srv = http.createServer(handler!);
          srv.on('upgrade', handleUpgrade);
          servers.push(srv);
        }
        await new Promise<void>((resolve, reject) => {
          srv.once('error', reject);
          srv.listen(port, host, () => {
            srv.off('error', reject);
            resolve();
          });
        });
        const a = srv.address() as import('node:net').AddressInfo;
        addrs.push(`http://${a.address}:${a.port}`);
      }
      return addrs;
    },
    async close() {
      clearInterval(moduleSync);
      host.shutdown();
      clearInterval(revalidate);
      clearInterval(sweeper);
      for (const c of conns) c.ws.terminate();
      // fastify.listen() 을 안 거쳤으므로 서버는 우리가 닫는다
      for (const s of servers) {
        if (!s.listening) continue;
        const done = new Promise((r) => s.close(() => r(null)));
        s.closeAllConnections();
        await done;
      }
      await fastify.close();
      db.close();
    },
  };
}
