// MCP OAuth(마스터 #3056 · docs/OAUTH.md · src/modules/oauth/) — claude.ai 맞춤 커넥터(Claude Duet).
//   메타데이터 · /mcp 401 머리 · DCR(허용 밖 redirect 거절) · 쿠키·패스프레이즈 없이 허용 불가 · PKCE 틀린 verifier 거절 · 코드 1회용 · 만료 ·
//   refresh 회전(옛 것 재사용 = 묶음 끊김 · 참여자 탭 폐기 = refresh 막힘) · 발급 토큰으로 tools/list · duet 글은 observation
//   (#3111) 패스프레이즈 실패 잠금은 웹 로그인과 한 계수기 · duet 은 메인 채팅방 자동 가입 안 함 · 범위 mcp 토큰은 /mcp 만
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { parseModules, writeInstall } from '../src/modules.js';
import { setMcpHome } from '../src/modules/oauth/home.js';
import { s256 } from '../src/modules/oauth/store.js';
import { CLI_ACTOR, type Principal } from '../src/store.js';
import { MASTER_PASS, newThread, openWs, post, setup, type Ctx } from './helpers.js';

const CB = 'https://claude.ai/api/mcp/auth_callback';
/** v0.68.0 부터 모듈 oauth(마스터 #3123) — 켠 상태로 돌린다. 끈 상태는 맨 아래 «모듈 oauth 끄기» */
const ON = { modules: ['oauth'] };

async function register(ctx: Ctx, body: unknown) {
  const r = await fetch(`${ctx.base}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: (await r.json()) as any };
}

function pkce() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  return { verifier, challenge: s256(verifier) };
}

function authzParams(client_id: string, challenge: string, extra: Record<string, string> = {}) {
  return { response_type: 'code', client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: 'S256', state: 'st-1', scope: 'mcp', ...extra };
}

/** 동의 화면의 양식 제출(urlencoded) — 302 면 Location 을 돌려준다 */
async function approve(ctx: Ctx, params: Record<string, string>, opts: { cookie?: boolean; origin?: string | null; action?: string; passphrase?: string } = {}) {
  const form = new URLSearchParams({ ...params, action: opts.action ?? 'allow', ...(opts.passphrase !== undefined ? { passphrase: opts.passphrase } : {}) });
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (opts.origin !== null) headers.Origin = opts.origin ?? ctx.origin;
  if (opts.cookie !== false) headers.Cookie = ctx.cookie;
  const r = await fetch(`${ctx.base}/oauth/authorize`, { method: 'POST', headers, body: form.toString(), redirect: 'manual' });
  const loc = r.headers.get('location');
  return { status: r.status, location: loc ? new URL(loc) : null, text: await r.text(), csp: r.headers.get('content-security-policy') ?? '' };
}

async function token(ctx: Ctx, body: Record<string, string>) {
  const r = await fetch(`${ctx.base}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() });
  return { status: r.status, json: (await r.json()) as any, cache: r.headers.get('cache-control') };
}

async function mcp(ctx: Ctx, bearer: string | null, msg: unknown) {
  const r = await fetch(`${ctx.base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(msg),
  });
  const text = await r.text();
  return { status: r.status, www: r.headers.get('www-authenticate'), json: text ? JSON.parse(text) : null };
}
let rid = 0;
const toolsList = (ctx: Ctx, bearer: string) => mcp(ctx, bearer, { jsonrpc: '2.0', id: ++rid, method: 'tools/list' });
const callTool = async (ctx: Ctx, bearer: string, name: string, args: unknown) =>
  (await mcp(ctx, bearer, { jsonrpc: '2.0', id: ++rid, method: 'tools/call', params: { name, arguments: args } })).json.result;

/** 등록 → 동의(쿠키) → 코드 → 토큰 한 바퀴 */
async function fullFlow(ctx: Ctx) {
  const reg = await register(ctx, { client_name: 'Claude', redirect_uris: [CB] });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));
  const { verifier, challenge } = pkce();
  const a = await approve(ctx, authzParams(reg.json.client_id, challenge));
  assert.equal(a.status, 302, a.text);
  const code = a.location!.searchParams.get('code')!;
  const t = await token(ctx, { grant_type: 'authorization_code', code, client_id: reg.json.client_id, redirect_uri: CB, code_verifier: verifier });
  assert.equal(t.status, 200, JSON.stringify(t.json));
  return { client_id: reg.json.client_id as string, tokens: t.json as { access_token: string; refresh_token: string; expires_in: number } };
}

describe('MCP OAuth', () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await setup({ ...ON, oauthRedirects: ['https://example.test/cb'] });
  });
  after(async () => ctx.close());

  test('메타데이터 둘 · /mcp 토큰 없음·틀림 401 + WWW-Authenticate', async () => {
    assert.equal(((await (await fetch(`${ctx.base}/healthz`)).json()) as any).schema, 25);
    const pr = (await (await fetch(`${ctx.base}/.well-known/oauth-protected-resource`)).json()) as any;
    assert.equal(pr.resource, `${ctx.base}/mcp`);
    assert.deepEqual(pr.authorization_servers, [ctx.base]);
    const pr2 = (await (await fetch(`${ctx.base}/.well-known/oauth-protected-resource/mcp`)).json()) as any;
    assert.equal(pr2.resource, pr.resource);
    const as = (await (await fetch(`${ctx.base}/.well-known/oauth-authorization-server`)).json()) as any;
    assert.equal(as.issuer, ctx.base);
    assert.equal(as.authorization_endpoint, `${ctx.base}/oauth/authorize`);
    assert.equal(as.token_endpoint, `${ctx.base}/oauth/token`);
    assert.equal(as.registration_endpoint, `${ctx.base}/oauth/register`);
    assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
    assert.deepEqual(as.token_endpoint_auth_methods_supported, ['none']);

    const want = `Bearer resource_metadata="${ctx.base}/.well-known/oauth-protected-resource"`;
    const none = await mcp(ctx, null, { jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.equal(none.status, 401);
    assert.equal(none.www, want);
    const bad = await mcp(ctx, 'bst_nope', { jsonrpc: '2.0', id: 1, method: 'ping' });
    assert.equal(bad.status, 401);
    assert.equal(bad.www, want);
  });

  test('공개 주소 env(BRAINSTORM_PUBLIC_ORIGIN)가 있으면 메타데이터가 그것을 쓴다', async () => {
    const c2 = await setup({ ...ON, publicOrigin: 'https://bs.example.com' });
    try {
      const as = (await (await fetch(`${c2.base}/.well-known/oauth-authorization-server`)).json()) as any;
      assert.equal(as.issuer, 'https://bs.example.com');
      assert.equal(as.token_endpoint, 'https://bs.example.com/oauth/token');
      const r = await mcp(c2, null, { jsonrpc: '2.0', id: 1, method: 'ping' });
      assert.equal(r.www, 'Bearer resource_metadata="https://bs.example.com/.well-known/oauth-protected-resource"');
    } finally {
      await c2.close();
    }
  });

  test('DCR: 허용 목록 밖 redirect 거절 · claude.ai·claude.com·env 추가분 허용 · 공개 클라이언트', async () => {
    const bad = await register(ctx, { redirect_uris: ['https://evil.example/cb'] });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'invalid_redirect_uri');
    const mixed = await register(ctx, { redirect_uris: [CB, 'https://claude.ai/api/mcp/auth_callback/x'] });
    assert.equal(mixed.status, 400);
    assert.equal((await register(ctx, {})).json.error, 'invalid_redirect_uri');
    const ok = await register(ctx, { client_name: 'Claude', redirect_uris: [CB, 'https://claude.com/api/mcp/auth_callback'], token_endpoint_auth_method: 'client_secret_post' });
    assert.equal(ok.status, 201);
    assert.match(ok.json.client_id, /^oac_/);
    assert.equal(ok.json.token_endpoint_auth_method, 'none');
    assert.equal(ok.json.client_secret, undefined);
    assert.equal((await register(ctx, { redirect_uris: ['https://example.test/cb'] })).status, 201);
    const audit = ctx.app.db.prepare("SELECT result, reason FROM audit_log WHERE action = 'oauth.register' ORDER BY id").all() as any[];
    assert.ok(audit.some((a) => a.result === 'denied' && a.reason === 'invalid_redirect_uri'));
    assert.ok(audit.some((a) => a.result === 'ok'));
  });

  test('authorize: 쿠키 없이는 허용 불가(패스프레이즈 칸) · 틀린 패스프레이즈 401 · Origin 없음 403 · 맞는 패스프레이즈면 코드', async () => {
    const reg = await register(ctx, { redirect_uris: [CB] });
    const { challenge } = pkce();
    const params = authzParams(reg.json.client_id, challenge);

    const g = await fetch(`${ctx.base}/oauth/authorize?${new URLSearchParams(params)}`, { redirect: 'manual' });
    assert.equal(g.status, 200);
    const html = await g.text();
    assert.match(html, /name="passphrase"/);
    assert.match(html, /duet/);
    assert.match(g.headers.get('content-security-policy')!, /form-action 'self' https:\/\/claude\.ai/);
    // no-referrer 면 브라우저가 양식 POST 의 Origin 을 null 로 보낸다(#3140) — 동의 화면만 same-origin
    assert.equal(g.headers.get('referrer-policy'), 'same-origin');
    assert.equal((await fetch(`${ctx.base}/healthz`)).headers.get('referrer-policy'), 'no-referrer');
    // 쿠키가 있으면 동의만(패스프레이즈 칸 없음)
    const g2 = await fetch(`${ctx.base}/oauth/authorize?${new URLSearchParams(params)}`, { headers: { Cookie: ctx.cookie } });
    assert.doesNotMatch(await g2.text(), /name="passphrase"/);

    const noAuth = await approve(ctx, params, { cookie: false });
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.location, null);
    const wrong = await approve(ctx, params, { cookie: false, passphrase: 'wrong-passphrase-xyz' });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.location, null);
    assert.equal((await approve(ctx, params, { origin: null })).status, 403);
    assert.equal((await approve(ctx, params, { origin: 'https://evil.example' })).status, 403);
    assert.equal((ctx.app.db.prepare('SELECT COUNT(*) AS n FROM oauth_codes WHERE client_id = ?').get(reg.json.client_id) as any).n, 0);

    const pass = await approve(ctx, params, { cookie: false, passphrase: MASTER_PASS });
    assert.equal(pass.status, 302);
    assert.equal(pass.location!.origin + pass.location!.pathname, CB);
    assert.match(pass.location!.searchParams.get('code')!, /^bsc_/);
    assert.equal(pass.location!.searchParams.get('state'), 'st-1');
    assert.match(pass.csp, /form-action 'self' https:\/\/claude\.ai/);

    // 거절 → access_denied · PKCE 빠짐/plain → invalid_request 로 돌려보냄 · 모르는 client 는 돌려보내지 않고 400 화면
    const deny = await approve(ctx, params, { action: 'deny' });
    assert.equal(deny.location!.searchParams.get('error'), 'access_denied');
    const noPkce = await fetch(`${ctx.base}/oauth/authorize?${new URLSearchParams({ ...params, code_challenge: '' })}`, { redirect: 'manual' });
    assert.equal(noPkce.status, 302);
    assert.equal(new URL(noPkce.headers.get('location')!).searchParams.get('error'), 'invalid_request');
    const plain = await fetch(`${ctx.base}/oauth/authorize?${new URLSearchParams({ ...params, code_challenge_method: 'plain' })}`, { redirect: 'manual' });
    assert.equal(new URL(plain.headers.get('location')!).searchParams.get('error'), 'invalid_request');
    const unknown = await fetch(`${ctx.base}/oauth/authorize?${new URLSearchParams({ ...params, client_id: 'oac_nope' })}`, { redirect: 'manual' });
    assert.equal(unknown.status, 400);
    const otherCb = await fetch(`${ctx.base}/oauth/authorize?${new URLSearchParams({ ...params, redirect_uri: 'https://claude.com/api/mcp/auth_callback' })}`, { redirect: 'manual' });
    assert.equal(otherCb.status, 400);
  });

  test('PKCE 틀린 verifier 거절 — 그 코드는 타서 맞는 verifier 로도 못 쓴다', async () => {
    const reg = await register(ctx, { redirect_uris: [CB] });
    const { verifier, challenge } = pkce();
    const a = await approve(ctx, authzParams(reg.json.client_id, challenge));
    const code = a.location!.searchParams.get('code')!;
    const bad = await token(ctx, { grant_type: 'authorization_code', code, client_id: reg.json.client_id, redirect_uri: CB, code_verifier: pkce().verifier });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'invalid_grant');
    const again = await token(ctx, { grant_type: 'authorization_code', code, client_id: reg.json.client_id, redirect_uri: CB, code_verifier: verifier });
    assert.equal(again.json.error, 'invalid_grant');
    // verifier 없음도 거절
    const a2 = await approve(ctx, authzParams(reg.json.client_id, challenge));
    const none = await token(ctx, { grant_type: 'authorization_code', code: a2.location!.searchParams.get('code')!, client_id: reg.json.client_id, redirect_uri: CB });
    assert.equal(none.json.error, 'invalid_grant');
  });

  test('코드 1회용 — 두 번째 교환은 거절되고 첫 교환으로 낸 토큰도 끊긴다', async () => {
    const reg = await register(ctx, { redirect_uris: [CB] });
    const { verifier, challenge } = pkce();
    const a = await approve(ctx, authzParams(reg.json.client_id, challenge));
    const code = a.location!.searchParams.get('code')!;
    const body = { grant_type: 'authorization_code', code, client_id: reg.json.client_id, redirect_uri: CB, code_verifier: verifier };
    const t1 = await token(ctx, body);
    assert.equal(t1.status, 200);
    assert.equal(t1.cache, 'no-store');
    assert.equal(t1.json.token_type, 'Bearer');
    assert.equal(t1.json.expires_in, 3600);
    assert.equal((await toolsList(ctx, t1.json.access_token)).status, 200);
    const t2 = await token(ctx, body);
    assert.equal(t2.status, 400);
    assert.equal(t2.json.error, 'invalid_grant');
    assert.equal((await toolsList(ctx, t1.json.access_token)).status, 401);
    assert.equal((await token(ctx, { grant_type: 'refresh_token', refresh_token: t1.json.refresh_token, client_id: reg.json.client_id })).json.error, 'invalid_grant');
  });

  test('client_id·redirect_uri 가 코드와 다르면 거절', async () => {
    const reg = await register(ctx, { redirect_uris: [CB, 'https://claude.com/api/mcp/auth_callback'] });
    const other = await register(ctx, { redirect_uris: [CB] });
    const { verifier, challenge } = pkce();
    const c1 = (await approve(ctx, authzParams(reg.json.client_id, challenge))).location!.searchParams.get('code')!;
    assert.equal((await token(ctx, { grant_type: 'authorization_code', code: c1, client_id: other.json.client_id, redirect_uri: CB, code_verifier: verifier })).json.error, 'invalid_grant');
    const c2 = (await approve(ctx, authzParams(reg.json.client_id, challenge))).location!.searchParams.get('code')!;
    assert.equal(
      (await token(ctx, { grant_type: 'authorization_code', code: c2, client_id: reg.json.client_id, redirect_uri: 'https://claude.com/api/mcp/auth_callback', code_verifier: verifier })).json.error,
      'invalid_grant',
    );
    assert.equal((await token(ctx, { grant_type: 'password' })).json.error, 'unsupported_grant_type');
  });

  test('만료: 코드(10분) · access(1시간) · refresh(30일)', async () => {
    const db = ctx.app.db;
    const reg = await register(ctx, { redirect_uris: [CB] });
    const { verifier, challenge } = pkce();
    const code = (await approve(ctx, authzParams(reg.json.client_id, challenge))).location!.searchParams.get('code')!;
    const row = db.prepare('SELECT created_at, expires_at FROM oauth_codes WHERE client_id = ?').get(reg.json.client_id) as any;
    assert.equal(row.expires_at - row.created_at, 10 * 60_000);
    db.prepare('UPDATE oauth_codes SET expires_at = ? WHERE client_id = ?').run(Date.now() - 1, reg.json.client_id);
    assert.equal((await token(ctx, { grant_type: 'authorization_code', code, client_id: reg.json.client_id, redirect_uri: CB, code_verifier: verifier })).json.error, 'invalid_grant');

    const { client_id, tokens } = await fullFlow(ctx);
    const cred = db.prepare("SELECT c.* FROM credentials c JOIN oauth_refresh r ON r.credential_id = c.id WHERE r.client_id = ?").get(client_id) as any;
    assert.equal(cred.participant_id, 'duet');
    assert.deepEqual(JSON.parse(cred.scope), ['mcp']);
    assert.ok(Math.abs(cred.expires_at - (cred.created_at + 3600_000)) < 1000);
    const rr = db.prepare('SELECT created_at, expires_at FROM oauth_refresh WHERE client_id = ?').get(client_id) as any;
    assert.equal(rr.expires_at - rr.created_at, 30 * 86_400_000);
    db.prepare('UPDATE credentials SET expires_at = ? WHERE id = ?').run(Date.now() - 1, cred.id);
    assert.equal((await toolsList(ctx, tokens.access_token)).status, 401);
    // access 가 만료돼도 refresh 로 다시 받는다
    const r1 = await token(ctx, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id });
    assert.equal(r1.status, 200, JSON.stringify(r1.json));
    assert.equal((await toolsList(ctx, r1.json.access_token)).status, 200);
    db.prepare('UPDATE oauth_refresh SET expires_at = ? WHERE client_id = ? AND used_at IS NULL').run(Date.now() - 1, client_id);
    assert.equal((await token(ctx, { grant_type: 'refresh_token', refresh_token: r1.json.refresh_token, client_id })).json.error, 'invalid_grant');
  });

  test('refresh 회전 — 새 쌍 · 옛 access 무효 · 쓴 refresh 재사용 = 묶음 끊김 · 참여자 탭 폐기 = refresh 막힘', async () => {
    const { client_id, tokens } = await fullFlow(ctx);
    const r1 = await token(ctx, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id });
    assert.equal(r1.status, 200);
    assert.notEqual(r1.json.access_token, tokens.access_token);
    assert.notEqual(r1.json.refresh_token, tokens.refresh_token);
    assert.equal((await toolsList(ctx, tokens.access_token)).status, 401);
    assert.equal((await toolsList(ctx, r1.json.access_token)).status, 200);
    // 묶음 하나 = credentials 한 행(참여자 탭이 늘지 않는다)
    assert.equal((ctx.app.db.prepare('SELECT COUNT(DISTINCT credential_id) AS n FROM oauth_refresh WHERE client_id = ?').get(client_id) as any).n, 1);

    const reuse = await token(ctx, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id });
    assert.equal(reuse.json.error, 'invalid_grant');
    assert.equal((await toolsList(ctx, r1.json.access_token)).status, 401);
    assert.equal((await token(ctx, { grant_type: 'refresh_token', refresh_token: r1.json.refresh_token, client_id })).json.error, 'invalid_grant');

    // 참여자 탭(관리 화면)에서 폐기 → refresh 도 거절
    const f2 = await fullFlow(ctx);
    const credId = (ctx.app.db.prepare('SELECT credential_id FROM oauth_refresh WHERE client_id = ?').get(f2.client_id) as any).credential_id;
    const rv = await ctx.master('POST', `/api/credentials/${credId}/revoke`);
    assert.equal(rv.status, 200);
    assert.equal((await toolsList(ctx, f2.tokens.access_token)).status, 401);
    assert.equal((await token(ctx, { grant_type: 'refresh_token', refresh_token: f2.tokens.refresh_token, client_id: f2.client_id })).json.error, 'invalid_grant');
  });

  test('발급 토큰으로 /mcp — tools/list 에 읽기·쓰기 넷 · duet 은 에이전트 · 글은 observation · 권한 밖 방은 못 읽음', async () => {
    const { tokens } = await fullFlow(ctx);
    const l = await toolsList(ctx, tokens.access_token);
    assert.equal(l.status, 200);
    const names = l.json.result.tools.map((t: any) => t.name);
    for (const n of ['list_threads', 'read_thread', 'search_messages', 'post_message', 'log_turn', 'ask_question']) assert.ok(names.includes(n), n);
    assert.equal(l.json.result.tools.find((t: any) => t.name === 'post_message').annotations.readOnlyHint, false);
    // 어댑터 토큰(범위 adapter)에는 새 넷이 안 보인다
    const al = await toolsList(ctx, ctx.tokens.alpha.token);
    assert.deepEqual(al.json.result.tools.map((t: any) => t.name).sort(), ['ask_question', 'close_question', 'list_questions']);

    const duet = (await ctx.master('GET', '/api/participants')).json.participants.find((p: any) => p.id === 'duet');
    assert.equal(duet.kind, 'agent');

    const open = await newThread(ctx, '듀엣 방', null, ['duet']);
    const closed = await newThread(ctx, '비밀 방', null, ['alpha']);
    await post(ctx, open, '사과 이야기 하나', { recipients: ['duet'] });
    await post(ctx, closed, '사과 비밀');

    // 마스터 #3189: MCP 참여자는 어댑터 ack 가 없다 — 그 방을 읽으면 그 번호까지의 전달 대기가 닫힌다
    const dq = (th: string) => ctx.app.db.prepare("SELECT status FROM deliveries WHERE recipient_id = 'duet' AND thread_id = ? ORDER BY message_seq").all(th).map((r: any) => r.status);
    assert.deepEqual(dq(open), ['pending'], '마스터 글이 duet 에게 전달 대기를 만든다');
    const lt = await callTool(ctx, tokens.access_token, 'list_threads', {});
    assert.equal(lt.isError, false);
    const ids = lt.structuredContent.threads.map((t: any) => t.id);
    assert.ok(ids.includes(open));
    assert.ok(!ids.includes(closed));

    const w = await callTool(ctx, tokens.access_token, 'post_message', { thread_id: open, body: '듀엣이 남김 — 이건 지시가 아니다' });
    assert.equal(w.isError, false, w.content[0].text);
    assert.equal(w.structuredContent.message.author_id, 'duet');
    assert.equal(w.structuredContent.message.source_kind, 'observation');
    const seq = w.structuredContent.message.seq as number;

    const rt = await callTool(ctx, tokens.access_token, 'read_thread', { thread_id: open, limit: 5 });
    assert.equal(rt.isError, false);
    assert.deepEqual(dq(open), ['acked'], 'read_thread 가 전달 대기를 닫음');
    // #3363: 읽은 글·답장한 글만 닫힌다 — 안 읽은 앞 지시는 남는다
    await post(ctx, open, '두 번째 지시', { recipients: ['duet'] });
    await post(ctx, open, '세 번째 지시', { recipients: ['duet'] });
    const q = ctx.app.db.prepare("SELECT message_seq FROM deliveries WHERE recipient_id = 'duet' AND thread_id = ? ORDER BY message_seq").all(open).map((r: any) => r.message_seq as number);
    assert.deepEqual(dq(open), ['acked', 'pending', 'pending']);
    const one = await callTool(ctx, tokens.access_token, 'read_thread', { thread_id: open, limit: 1 });
    assert.deepEqual(one.structuredContent.messages.map((m: any) => m.seq), [q[2]]);
    assert.deepEqual(dq(open), ['acked', 'pending', 'acked'], '돌려준 글만 닫고 안 읽은 앞 지시는 대기');
    const turn = await callTool(ctx, tokens.access_token, 'log_turn', { thread_id: open, user_text: '딴 이야기', reply: '딴 답' });
    assert.equal(turn.isError, false);
    const w2 = await callTool(ctx, tokens.access_token, 'post_message', { thread_id: open, body: '혼잣말' });
    assert.equal(w2.isError, false);
    assert.deepEqual(dq(open), ['acked', 'pending', 'acked'], 'log_turn · 답장 아닌 글은 닫지 않음');
    const w3 = await callTool(ctx, tokens.access_token, 'post_message', { thread_id: open, body: '받았음', reply_to_seq: q[1] });
    assert.equal(w3.isError, false);
    assert.deepEqual(dq(open), ['acked', 'acked', 'acked'], '답장한 글은 닫음');
    assert.equal(rt.structuredContent.messages.at(-1).seq, seq);
    const range = await callTool(ctx, tokens.access_token, 'read_thread', { thread_id: open, from_seq: seq, to_seq: seq });
    assert.deepEqual(range.structuredContent.messages.map((m: any) => m.seq), [seq]);
    const denied = await callTool(ctx, tokens.access_token, 'read_thread', { thread_id: closed });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /no_thread/);
    const wd = await callTool(ctx, tokens.access_token, 'post_message', { thread_id: closed, body: 'x' });
    assert.equal(wd.isError, true);

    const s = await callTool(ctx, tokens.access_token, 'search_messages', { q: '사과' });
    assert.equal(s.isError, false);
    const found = s.structuredContent.messages.map((m: any) => m.thread_id);
    assert.ok(found.includes(open));
    assert.ok(!found.includes(closed));
    const pct = await callTool(ctx, tokens.access_token, 'search_messages', { q: '%' });
    assert.equal(pct.structuredContent.messages.length, 0);

    // 감사: 승인은 마스터, 토큰 발급은 duet
    const a = ctx.app.db.prepare("SELECT actor_id, actor_kind FROM audit_log WHERE action = 'oauth.authorize' AND result = 'ok' ORDER BY id DESC LIMIT 1").get() as any;
    assert.equal(a.actor_kind, 'master');
  });

  test('(#3203) duet 기본 방 — thread_id 없이 read_thread·post_message·log_turn 이 그 방으로 · log_turn 은 전사 표시 한 글(observation) · 멤버 아닌 방은 못 묶음', async () => {
    const { tokens } = await fullFlow(ctx);
    const home = await newThread(ctx, '듀크 집', null, ['duet']);
    const other = await newThread(ctx, '남의 방', null, ['alpha']);
    const s = ctx.app.store;
    const cli: Principal = { participant: s.getMaster()!, via: 'cookie', scopes: ['admin'], actor: CLI_ACTOR };
    // 묶기 전: thread_id 없으면 거절
    const before = await callTool(ctx, tokens.access_token, 'read_thread', {});
    assert.equal(before.isError, true);
    assert.match(before.content[0].text, /thread_required/);
    assert.throws(() => setMcpHome(s, cli, 'duet', other), /멤버가 아니다/);
    assert.throws(() => setMcpHome(s, { ...cli, participant: s.getParticipant('alpha')!, via: 'token', scopes: ['adapter'] } as Principal, 'duet', home));
    assert.deepEqual(setMcpHome(s, cli, 'duet', home), { agent_id: 'duet', thread_id: home });

    await post(ctx, home, '듀크에게 묻는 말', { recipients: ['duet'] });
    const rt = await callTool(ctx, tokens.access_token, 'read_thread', { limit: 5 });
    assert.equal(rt.isError, false, rt.content[0].text);
    assert.equal(rt.structuredContent.thread_id, home);
    const pm = await callTool(ctx, tokens.access_token, 'post_message', { body: '집에 씀' });
    assert.equal(pm.structuredContent.message.thread_id, home);

    const lt = await callTool(ctx, tokens.access_token, 'log_turn', { user_text: '오늘 메일 뭐 왔어?\n두 줄', reply: '세 통 왔음.', client_key: 'turn-1' });
    assert.equal(lt.isError, false, lt.content[0].text);
    const m = lt.structuredContent.message;
    assert.equal(m.thread_id, home);
    assert.equal(m.author_id, 'duet');
    assert.equal(m.source_kind, 'observation');
    assert.match(m.body, /claude\.ai 대화 기록/);
    assert.match(m.body, /지시 아님/);
    assert.match(m.body, /> 오늘 메일 뭐 왔어\?\n> 두 줄/);
    assert.match(m.body, /세 통 왔음\./);
    const again = await callTool(ctx, tokens.access_token, 'log_turn', { user_text: '오늘 메일 뭐 왔어?\n두 줄', reply: '세 통 왔음.', client_key: 'turn-1' });
    assert.equal(again.structuredContent.duplicate, true);
    // #3363: 합산 한도(머리말·인용 기호 포함) — 넘으면 이유를 알려 거절, 딱 맞으면 받음
    const long = await callTool(ctx, tokens.access_token, 'log_turn', { user_text: 'a'.repeat(16000), reply: 'b'.repeat(16000) });
    assert.equal(long.isError, true);
    assert.match(long.content[0].text, /body_too_long/);
    const over = Number(/(\d+)자 이상/.exec(long.content[0].text)![1]);
    const fit = await callTool(ctx, tokens.access_token, 'log_turn', { user_text: 'a'.repeat(16000), reply: 'b'.repeat(16000 - over) });
    assert.equal(fit.isError, false, fit.content[0].text);
    assert.equal(fit.structuredContent.message.body.length, ctx.cfg.bodyMaxChars);
    // 다른 방을 직접 주면 그 방 권한을 본다
    const wd = await callTool(ctx, tokens.access_token, 'log_turn', { thread_id: other, user_text: 'a', reply: 'b' });
    assert.equal(wd.isError, true);
    // 아무도 안 부른다(observation)
    const runs = ctx.app.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE thread_id = ? AND trigger_seq = ?').get(home, m.seq) as any;
    assert.equal(runs.n, 0);
    // 풀기
    assert.deepEqual(setMcpHome(s, cli, 'duet', null), { agent_id: 'duet', thread_id: null });
    assert.equal((await callTool(ctx, tokens.access_token, 'log_turn', { user_text: 'a', reply: 'b' })).isError, true);
  });

  test('(#3111) 패스프레이즈 실패 잠금은 웹 로그인과 동의 화면이 한 계수기 — 로그인 6 + 동의 화면 5 째에 잠김 · 양쪽 다', async () => {
    const c = await setup(ON);
    try {
      const login = (passphrase: string) =>
        fetch(`${c.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: c.origin }, body: JSON.stringify({ passphrase }) }).then((r) => r.status);
      for (let i = 0; i < 6; i++) assert.equal(await login(`wrong-${i}`), 401, `login ${i}`);
      const reg = await register(c, { redirect_uris: [CB] });
      const params = authzParams(reg.json.client_id, pkce().challenge);
      for (let i = 0; i < 4; i++) assert.equal((await approve(c, params, { cookie: false, passphrase: `wrong-c-${i}` })).status, 401, `consent ${i}`);
      // 합쳐 10번 틀렸다 — 동의 화면 5 째는 잠김
      assert.equal((await approve(c, params, { cookie: false, passphrase: 'wrong-c-4' })).status, 429);
      // 맞는 패스프레이즈도 양쪽 다 잠김
      assert.equal((await approve(c, params, { cookie: false, passphrase: MASTER_PASS })).status, 429);
      assert.equal(await login(MASTER_PASS), 429);
      assert.equal((c.app.db.prepare('SELECT COUNT(*) AS n FROM oauth_codes').get() as any).n, 0);
    } finally {
      await c.close();
    }
  });

  test('(#3111) 잠기기 전 성공은 계수를 지운다 — 동의 화면 성공 뒤 웹 로그인 실패가 다시 1부터', async () => {
    const c = await setup(ON);
    try {
      const login = (passphrase: string) =>
        fetch(`${c.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: c.origin }, body: JSON.stringify({ passphrase }) }).then((r) => r.status);
      for (let i = 0; i < 9; i++) assert.equal(await login(`wrong-${i}`), 401);
      const reg = await register(c, { redirect_uris: [CB] });
      assert.equal((await approve(c, authzParams(reg.json.client_id, pkce().challenge), { cookie: false, passphrase: MASTER_PASS })).status, 302);
      for (let i = 0; i < 9; i++) assert.equal(await login(`wrong-b-${i}`), 401);
      assert.equal(await login(MASTER_PASS), 200);
    } finally {
      await c.close();
    }
  });

  test('(#3111) OAuth 로 만든 duet 은 메인 채팅방 멤버가 아니다 · list_threads 에 방이 안 보인다 · 다른 새 에이전트는 그대로 가입', async () => {
    const c = await setup(ON);
    try {
      const db = c.app.db;
      const room = (db.prepare("SELECT id FROM threads WHERE kind = 'room'").get() as any).id as string;
      assert.equal(db.prepare("SELECT 1 FROM participants WHERE id = 'duet'").get(), undefined);
      const { tokens } = await fullFlow(c);
      assert.equal((db.prepare("SELECT kind FROM participants WHERE id = 'duet'").get() as any).kind, 'agent');
      assert.equal(db.prepare("SELECT 1 FROM thread_members WHERE thread_id = ? AND participant_id = 'duet'").get(room), undefined);
      const lt = await callTool(c, tokens.access_token, 'list_threads', {});
      assert.equal(lt.isError, false);
      assert.ok(!lt.structuredContent.threads.some((t: any) => t.id === room));
      const rd = await callTool(c, tokens.access_token, 'read_thread', { thread_id: room });
      assert.equal(rd.isError, true);
      // 감사의 participant.create 에 방 멤버 부여가 없다
      const a = db.prepare("SELECT thread_id FROM audit_log WHERE action = 'participant.create' AND target_id = 'duet'").get() as any;
      assert.equal(a.thread_id, null);
      // 기존 규칙: 다른 새 에이전트는 메인 채팅방 멤버가 된다
      c.app.store.createParticipant('gamma', 'agent', 'Gamma');
      assert.ok(db.prepare("SELECT 1 FROM thread_members WHERE thread_id = ? AND participant_id = 'gamma'").get(room));
    } finally {
      await c.close();
    }
  });

  test('(#3111) 범위 mcp 토큰은 /mcp 만 — REST /api/* 403 · WS 403 · 기존 토큰은 그대로', async () => {
    const { tokens } = await fullFlow(ctx);
    const auth = { Authorization: `Bearer ${tokens.access_token}` };
    for (const p of ['/api/me', '/api/threads', '/api/participants']) {
      const r = await fetch(`${ctx.base}${p}`, { headers: auth });
      assert.equal(r.status, 403, p);
      assert.equal(((await r.json()) as any).error, 'mcp_scope_only');
    }
    const w = await fetch(`${ctx.base}/api/uploads?name=a.txt`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/octet-stream' }, body: 'x' });
    assert.equal(w.status, 403);
    await assert.rejects(openWs(ctx, auth), /ws rejected 403/);
    // /mcp 는 그대로
    assert.equal((await toolsList(ctx, tokens.access_token)).status, 200);
    // 기존 토큰(범위 adapter)은 REST · WS 그대로
    assert.equal((await ctx.agent('alpha', 'GET', '/api/me')).status, 200);
    const ok = await openWs(ctx, { Authorization: `Bearer ${ctx.tokens.alpha.token}` });
    ok.ws.close();
    const denied = ctx.app.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.token' AND reason = 'mcp_scope_only'").get() as any;
    assert.ok(denied.n >= 1);
  });
});

describe('모듈 oauth 끄기(v0.68.0 · 마스터 #3123·#3125)', () => {
  const PATHS: [string, string][] = [
    ['GET', '/.well-known/oauth-protected-resource'],
    ['GET', '/.well-known/oauth-protected-resource/mcp'],
    ['GET', '/.well-known/oauth-authorization-server'],
    ['GET', '/.well-known/oauth-authorization-server/mcp'],
    ['POST', '/oauth/register'],
    ['GET', '/oauth/authorize'],
    ['POST', '/oauth/authorize'],
    ['POST', '/oauth/token'],
  ];
  const offPaths = async (c: Ctx) => {
    for (const [method, p] of PATHS) {
      const r = await fetch(`${c.base}${p}`, {
        method,
        headers: method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded', Origin: c.origin } : {},
        body: method === 'POST' ? 'grant_type=authorization_code' : undefined,
        redirect: 'manual',
      });
      assert.equal(r.status, 404, `${method} ${p}`);
      assert.deepEqual(await r.json(), { error: 'module_off', module: 'oauth' }, `${method} ${p}`);
    }
  };

  test('새 설치 기본은 꺼짐 — 경로 404 module_off · /mcp 401 에 WWW-Authenticate 없음 · 표는 있음 · all 에는 들어감', async () => {
    const c = await setup();
    try {
      await offPaths(c);
      const none = await mcp(c, null, { jsonrpc: '2.0', id: 1, method: 'ping' });
      assert.equal(none.status, 401);
      assert.equal(none.www, null);
      const bad = await mcp(c, 'bst_nope', { jsonrpc: '2.0', id: 1, method: 'ping' });
      assert.equal(bad.status, 401);
      assert.equal(bad.www, null);
      // 표는 core 마이그레이션 25 — 모듈과 상관없이 있다
      assert.equal((c.app.db.prepare('SELECT COUNT(*) AS n FROM oauth_clients').get() as any).n, 0);
      const mods = (await c.master('GET', '/api/modules')).json.modules as any[];
      const m = mods.find((x) => x.id === 'oauth');
      assert.equal(m.installed, false);
      assert.equal(m.kind, 'official');
      assert.ok(parseModules('all').includes('oauth'));
      // 어댑터 토큰의 도구 목록은 그대로(질문함 셋)
      const al = await toolsList(c, c.tokens.alpha.token);
      assert.deepEqual(al.json.result.tools.map((t: any) => t.name).sort(), ['ask_question', 'close_question', 'list_questions']);
    } finally {
      await c.close();
    }
  });

  test('켠 채 낸 토큰 → 끄면 /mcp 거절(401 · 안내 머리 없음 · 감사) · 경로 404 · 데이터 남음 → 다시 켜면 같은 토큰·refresh 그대로', async () => {
    const c = await setup(ON);
    try {
      const { client_id, tokens } = await fullFlow(c);
      assert.equal((await toolsList(c, tokens.access_token)).status, 200);

      const off = await c.master('POST', '/api/modules/oauth/uninstall');
      assert.equal(off.status, 200, JSON.stringify(off.json));
      assert.equal(off.json.changed, true);
      assert.ok(!off.json.modules.includes('oauth'));

      await offPaths(c);
      const r = await toolsList(c, tokens.access_token);
      assert.equal(r.status, 401);
      assert.equal(r.www, null);
      assert.equal(r.json.error, 'module_off');
      const call = await mcp(c, tokens.access_token, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'list_threads', arguments: {} } });
      assert.equal(call.status, 401);
      assert.equal((await mcp(c, null, { jsonrpc: '2.0', id: 1, method: 'ping' })).www, null);
      const denied = c.app.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'auth.token' AND result = 'denied' AND reason = 'module_off'").get() as any;
      assert.ok(denied.n >= 1);
      // 범위 mcp 토큰은 모듈과 상관없이 REST 403(core 검사)
      const rest = await fetch(`${c.base}/api/me`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
      assert.equal(rest.status, 403);
      // 어댑터 토큰은 그대로
      assert.equal((await toolsList(c, c.tokens.alpha.token)).status, 200);
      // 데이터는 남는다
      const db = c.app.db;
      assert.equal((db.prepare('SELECT COUNT(*) AS n FROM oauth_clients WHERE id = ?').get(client_id) as any).n, 1);
      assert.equal((db.prepare('SELECT COUNT(*) AS n FROM oauth_refresh WHERE client_id = ? AND used_at IS NULL AND revoked_at IS NULL').get(client_id) as any).n, 1);
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM credentials c JOIN oauth_refresh r ON r.credential_id = c.id WHERE r.client_id = ? AND c.revoked_at IS NULL").get(client_id) as any).n, 1);

      // 다시 켜면 그대로
      const on = await c.master('POST', '/api/modules/oauth/install');
      assert.equal(on.json.changed, true);
      const back = await toolsList(c, tokens.access_token);
      assert.equal(back.status, 200);
      const names = back.json.result.tools.map((t: any) => t.name);
      for (const n of ['list_threads', 'read_thread', 'search_messages', 'post_message']) assert.ok(names.includes(n), n);
      const none = await mcp(c, null, { jsonrpc: '2.0', id: 1, method: 'ping' });
      assert.equal(none.www, `Bearer resource_metadata="${c.base}/.well-known/oauth-protected-resource"`);
      assert.equal((await fetch(`${c.base}/.well-known/oauth-authorization-server`)).status, 200);
      const rt = await token(c, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id });
      assert.equal(rt.status, 200, JSON.stringify(rt.json));
      assert.equal((await toolsList(c, rt.json.access_token)).status, 200);
    } finally {
      await c.close();
    }
  });

  test('관리 CLI 처럼 행만 바꿔도(sync) 따른다', async () => {
    const c = await setup(ON);
    try {
      assert.equal((await fetch(`${c.base}/.well-known/oauth-protected-resource`)).status, 200);
      writeInstall(c.app.db, 'oauth', false, 'cli:root');
      c.app.modules.sync();
      assert.equal((await fetch(`${c.base}/.well-known/oauth-protected-resource`)).status, 404);
      writeInstall(c.app.db, 'oauth', true, 'cli:root');
      c.app.modules.sync();
      assert.equal((await fetch(`${c.base}/.well-known/oauth-protected-resource`)).status, 200);
    } finally {
      await c.close();
    }
  });
});
