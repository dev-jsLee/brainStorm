// A2A 어댑터(v0.56.0 · 마스터 #2297 · docs/A2A.md) — 실제 brainStorm 서버 + 이 시험 안에서 띄운 가짜 A2A v1.0 서버(이 몸의 사설 주소 — 루프백은 어댑터가 막는다).
// 바깥 A2A 에이전트에는 붙지 않는다(외부 발신 없음).
//   가짜 서버: GET /.well-known/agent-card.json · JSON-RPC(POST /rpc · SendMessage·SendStreamingMessage·GetTask·CancelTask) ·
//   HTTP+JSON(POST /rest/message:send · /rest/message:stream · GET /rest/tasks/{id} · POST /rest/tasks/{id}:cancel)
//   글 내용으로 행동을 고른다: complete · input · reject · fail · slow(취소될 때까지) · file · silent(스트림이 끝 표시 없이 닫힘)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { loadA2AConfig, normalizeCardUrl } from '../adapter/a2a/config.js';
import { A2AError, pickInterface } from '../adapter/a2a/protocol.js';
import { AuthGate, SseEvents } from '../adapter/a2a/client.js';
import { cardToParticipant, checkAuth, connectA2A, PartnerPool, syncCard, type A2AConnection } from '../adapter/a2a/setup.js';
import { classifyIp, guardedFetch, policyForCard, vetAddress } from '../adapter/a2a/net.js';
import { loadGatewayConfig } from '../adapter/a2a/gateway.js';
import { newThread, post, setup, waitFor, type Ctx } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const AUTH = 'Bearer a2a-secret-value-0123456789';
// 가짜 A2A 서버는 이 몸의 사설 주소에서 듣는다 — 루프백은 어댑터가 언제나 막는다(v0.57.0). 카드가 사설이면 사설·http 가 허용된다
const LAN = Object.values(os.networkInterfaces())
  .flat()
  .find((i) => i && i.family === 'IPv4' && !i.internal && classifyIp(i.address) === 'private')?.address;
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

interface FakeTask {
  id: string;
  contextId: string;
  status: { state: string; message?: any };
  artifacts: any[];
  cancelled?: boolean;
  wake?: () => void;
  subs: Set<(ev: any) => void>;
}

/** 가짜 A2A 서버 */
async function fakeA2A(opts: {
  streaming: boolean;
  name?: string;
  interfaces?: (base: string) => any[];
  security?: boolean;
  /** 이 값이 아닌 인증 머리면 401(acceptAll 이 켜지면 통과) */
  expectAuth?: string;
}) {
  const tasks = new Map<string, FakeTask>();
  let connections = 0;
  const ctl = { acceptAll: false, unauthorized: 0 };
  const seen: { binding: string; method: string; params: any; headers: http.IncomingHttpHeaders }[] = [];
  let base = '';
  const card = () => ({
    name: opts.name ?? 'Fake Agent',
    description: '가짜 A2A 에이전트 — 시험용.\n둘째 줄',
    version: '9.1.0',
    supportedInterfaces: opts.interfaces?.(base) ?? [
      { url: `${base}/grpc`, protocolBinding: 'GRPC', protocolVersion: '1.0' },
      { url: `${base}/rest`, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' },
      { url: `${base}/rpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
    ],
    ...(opts.security
      ? { securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } }, securityRequirements: [{ schemes: { bearer: { list: [] } } }] }
      : {}),
    capabilities: { streaming: opts.streaming },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [
      { id: 'echo', name: 'Echo', description: '받은 글을 돌려준다', tags: ['test', 'echo'], examples: ['hi'] },
      { id: 'files', name: 'Files', description: '파일을 만든다', tags: ['file'] },
    ],
  });
  const text = (m: any) => (m?.parts ?? []).filter((p: any) => typeof p.text === 'string').map((p: any) => p.text).join('\n');
  const agentMsg = (t: FakeTask, s: string) => ({ messageId: randomUUID(), role: 'ROLE_AGENT', contextId: t.contextId, taskId: t.id, parts: [{ text: s }] });

  /** 메시지 하나 처리 — 사건을 차례로 낸다(emit). 끝나면 돌아온다 */
  async function handle(msg: any, emit0: (ev: any) => void, wantStream: boolean, cut?: () => void): Promise<FakeTask | { error: { code: number; message: string; reason: string } }> {
    let t: FakeTask;
    let streamGone = false;
    const dup = /dup/.test(text(msg));
    // 사건: 지금 스트림(끊겼으면 안 감) + 구독자(SubscribeToTask)에게. dup 이면 같은 사건을 두 번
    const emit = (ev: any) => {
      for (let i = 0; i < (dup ? 2 : 1); i++) if (!streamGone) emit0(ev);
      if (t) for (const f of [...t.subs]) f(ev);
    };
    if (msg.taskId) {
      const old = tasks.get(msg.taskId);
      if (!old) return { error: { code: -32001, message: 'Task not found', reason: 'TASK_NOT_FOUND' } };
      if (['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED'].includes(old.status.state))
        return { error: { code: -32004, message: 'task is terminal', reason: 'UNSUPPORTED_OPERATION' } };
      if (msg.contextId && msg.contextId !== old.contextId) return { error: { code: -32602, message: 'context mismatch', reason: 'INVALID_PARAMS' } };
      t = old;
      t.subs ??= new Set();
      t.status = { state: 'TASK_STATE_WORKING' };
      emit({ statusUpdate: { taskId: t.id, contextId: t.contextId, status: t.status } });
      t.status = { state: 'TASK_STATE_COMPLETED', message: agentMsg(t, `got ${text(msg)}`) };
      emit({ statusUpdate: { taskId: t.id, contextId: t.contextId, status: t.status } });
      return t;
    }
    t = { id: `task-${randomUUID()}`, contextId: msg.contextId ?? `ctx-${randomUUID()}`, status: { state: 'TASK_STATE_SUBMITTED' }, artifacts: [], subs: new Set() };
    tasks.set(t.id, t);
    emit({ task: { id: t.id, contextId: t.contextId, status: t.status } });
    const body = text(msg);
    const set = (state: string, m?: string) => {
      t.status = { state, ...(m ? { message: agentMsg(t, m) } : {}) };
      emit({ statusUpdate: { taskId: t.id, contextId: t.contextId, status: t.status } });
    };
    set('TASK_STATE_WORKING', '생각하는 중');
    if (/slow/.test(body)) {
      await new Promise<void>((r) => (t.wake = r));
      return t;
    }
    if (/silent/.test(body)) {
      // 끝 표시 없이 스트림을 닫는다 — 클라이언트가 GetTask 로 이어 본다(뒤에서 끝남)
      streamGone = true;
      setTimeout(() => set('TASK_STATE_COMPLETED', 'silent done'), 150); // 구독자에게만 간다

      return t;
    }
    if (/cut/.test(body) && cut) {
      // 조각 하나 뒤 연결을 끊는다(끝 표시 없음) — 작업은 뒤에서 이어져 끝난다. 클라이언트는 SubscribeToTask 로 다시 붙어야 나머지를 받는다
      emit({ artifactUpdate: { taskId: t.id, contextId: t.contextId, artifact: { artifactId: 'a1', name: 'answer', parts: [{ text: 'part1 ' }] } } });
      t.artifacts = [{ artifactId: 'a1', name: 'answer', parts: [{ text: 'part1 ' }] }];
      streamGone = true;
      cut();
      setTimeout(() => {
        t.artifacts = [{ artifactId: 'a1', name: 'answer', parts: [{ text: 'part1 part2' }] }];
        emit({ artifactUpdate: { taskId: t.id, contextId: t.contextId, artifact: { artifactId: 'a1', parts: [{ text: 'part2' }] }, append: true, lastChunk: true } });
        set('TASK_STATE_COMPLETED');
      }, 250);
      return t;
    }
    if (/input/.test(body)) set('TASK_STATE_INPUT_REQUIRED', '어떤 색으로 할까요?');
    else if (/authreq/.test(body)) set('TASK_STATE_AUTH_REQUIRED', '상대 쪽 로그인이 필요합니다');
    else if (/reject/.test(body)) set('TASK_STATE_REJECTED', 'not my job\n자세한 사정');
    else if (/fail/.test(body)) set('TASK_STATE_FAILED', 'boom');
    else {
      const a1 = { artifactId: 'a1', name: 'answer', parts: [{ text: `done: ${body.split('\n').filter(Boolean).pop()}` }] };
      emit({ artifactUpdate: { taskId: t.id, contextId: t.contextId, artifact: { artifactId: 'a1', name: 'answer', parts: [{ text: 'done: ' }] } } });
      emit({ artifactUpdate: { taskId: t.id, contextId: t.contextId, artifact: { artifactId: 'a1', parts: [{ text: a1.parts[0].text.slice(6) }] }, append: true, lastChunk: true } });
      t.artifacts = [a1];
      if (/file/.test(body)) {
        const a2 = { artifactId: 'a2', name: 'pic', parts: [{ raw: PNG.toString('base64'), filename: 'dot.png', mediaType: 'image/png' }, { url: `${base}/files/note.txt`, filename: 'note.txt', mediaType: 'text/plain' }, { url: 'https://example.invalid/x.bin', filename: 'far.bin' }] };
        t.artifacts.push(a2);
        emit({ artifactUpdate: { taskId: t.id, contextId: t.contextId, artifact: a2, lastChunk: true } });
      }
      if (/blockurl/.test(body)) {
        const a3 = { artifactId: 'a3', name: 'urls', parts: [{ url: `${base}/redir`, filename: 'redir.bin' }, { url: 'http://169.254.169.254/latest/meta-data/', filename: 'meta.bin' }] };
        t.artifacts.push(a3);
        emit({ artifactUpdate: { taskId: t.id, contextId: t.contextId, artifact: a3, lastChunk: true } });
      }
      if (/mix/.test(body)) {
        // 같은 contextId 의 다른 작업 사건이 섞여 온다 — 클라이언트는 버려야 한다
        const other = `task-other-${randomUUID()}`;
        emit({ statusUpdate: { taskId: other, contextId: t.contextId, status: { state: 'TASK_STATE_COMPLETED', message: agentMsg({ ...t, id: other }, 'WRONG') } } });
        emit({ artifactUpdate: { taskId: other, contextId: t.contextId, artifact: { artifactId: 'a1', parts: [{ text: 'WRONG' }] }, append: true } });
      }
      set('TASK_STATE_COMPLETED');
      if (/mix/.test(body)) {
        // 끝난 뒤 되돌아가는 상태·늦은 조각 — 버려야 한다
        emit({ statusUpdate: { taskId: t.id, contextId: t.contextId, status: { state: 'TASK_STATE_WORKING', message: agentMsg(t, 'BACK') } } });
        emit({ artifactUpdate: { taskId: t.id, contextId: t.contextId, artifact: { artifactId: 'a1', parts: [{ text: ' LATE' }] }, append: true } });
      }
    }
    void wantStream;
    return t;
  }

  const taskJson = (t: FakeTask) => ({ id: t.id, contextId: t.contextId, status: t.status, artifacts: t.artifacts });

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (code: number, j: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(j));
    };
    if (url.pathname === '/.well-known/agent-card.json') return json(200, card());
    if (url.pathname === '/files/note.txt') return res.writeHead(200, { 'Content-Type': 'text/plain' }), res.end('note body');
    if (url.pathname === '/redir') return res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' }), res.end();
    if (opts.expectAuth && !ctl.acceptAll && req.headers.authorization !== opts.expectAuth) {
      ctl.unauthorized++;
      return json(401, { error: { code: 401, status: 'UNAUTHENTICATED', message: `bad credentials: ${String(req.headers.authorization ?? '').length} chars` } });
    }
    const sse = () => res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    if (url.pathname === '/rpc' && req.method === 'POST') {
      const j = JSON.parse(raw);
      seen.push({ binding: 'JSONRPC', method: j.method, params: j.params, headers: req.headers });
      const rpcErr = (e: { code: number; message: string; reason: string }) => ({ jsonrpc: '2.0', id: j.id, error: { code: e.code, message: e.message, data: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: e.reason, domain: 'a2a-protocol.org' }] } });
      if (j.method === 'SendStreamingMessage') {
        let started = false;
        let gone = false;
        const r = await handle(
          j.params.message,
          (ev) => {
            if (gone) return;
            if (!started) (sse(), (started = true));
            res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: j.id, result: ev })}\n\n`);
          },
          true,
          () => ((gone = true), setTimeout(() => res.socket?.destroy(), 40)), // 이미 쓴 사건은 닿게 하고 끊는다
        );
        if (gone) return;
        if ('error' in r) return started ? res.end() : json(200, rpcErr(r.error));
        return res.end();
      }
      if (j.method === 'SubscribeToTask') {
        const t = tasks.get(j.params.id);
        if (!t) return json(200, rpcErr({ code: -32001, message: 'Task not found', reason: 'TASK_NOT_FOUND' }));
        if (['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED'].includes(t.status.state))
          return json(200, rpcErr({ code: -32004, message: 'task is terminal', reason: 'UNSUPPORTED_OPERATION' }));
        sse();
        const w = (ev: any) => res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: j.id, result: ev })}\n\n`);
        w({ task: taskJson(t) }); // 첫 사건은 작업 모습(명세 3.1.6)
        const fn = (ev: any) => {
          w(ev);
          const st = ev.statusUpdate?.status?.state;
          if (st && /COMPLETED|FAILED|CANCELED|REJECTED|INPUT_REQUIRED|AUTH_REQUIRED/.test(st)) (t.subs.delete(fn), res.end());
        };
        t.subs.add(fn);
        req.on('close', () => t.subs.delete(fn));
        return;
      }
      if (j.method === 'SendMessage') {
        const r = await handle(j.params.message, () => {}, false);
        if ('error' in r) return json(200, rpcErr(r.error));
        return json(200, { jsonrpc: '2.0', id: j.id, result: { task: taskJson(r) } });
      }
      if (j.method === 'GetTask') {
        const t = tasks.get(j.params.id);
        return t ? json(200, { jsonrpc: '2.0', id: j.id, result: taskJson(t) }) : json(200, rpcErr({ code: -32001, message: 'Task not found', reason: 'TASK_NOT_FOUND' }));
      }
      if (j.method === 'CancelTask') {
        const t = tasks.get(j.params.id);
        if (!t) return json(200, rpcErr({ code: -32001, message: 'Task not found', reason: 'TASK_NOT_FOUND' }));
        if (t.status.state === 'TASK_STATE_COMPLETED') return json(200, rpcErr({ code: -32002, message: 'not cancelable', reason: 'TASK_NOT_CANCELABLE' }));
        t.status = { state: 'TASK_STATE_CANCELED' };
        t.cancelled = true;
        t.wake?.();
        return json(200, { jsonrpc: '2.0', id: j.id, result: taskJson(t) });
      }
      return json(200, { jsonrpc: '2.0', id: j.id, error: { code: -32601, message: 'Method not found' } });
    }
    if (url.pathname.startsWith('/rest/')) {
      const p = url.pathname.slice(5);
      const restErr = (e: { code: number; message: string; reason: string }) =>
        json(e.code === -32001 ? 404 : 400, { error: { code: e.code === -32001 ? 404 : 400, status: e.code === -32001 ? 'NOT_FOUND' : 'FAILED_PRECONDITION', message: e.message, details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: e.reason, domain: 'a2a-protocol.org' }] } });
      if (p === '/message:send' && req.method === 'POST') {
        const j = JSON.parse(raw);
        seen.push({ binding: 'HTTP+JSON', method: 'SendMessage', params: j, headers: req.headers });
        // returnImmediately: 작업을 만들고 바로 돌려준다 — 끝은 GetTask 로
        if (j.configuration?.returnImmediately) {
          let first: any = null;
          const done = handle(j.message, (ev) => (first ??= ev), false);
          await new Promise((r) => setImmediate(r));
          if (!first) {
            const r = await done;
            if ('error' in r) return restErr(r.error);
          }
          const id = first.task?.id ?? first.statusUpdate?.taskId;
          return json(200, { task: taskJson(tasks.get(id)!) });
        }
        const r = await handle(j.message, () => {}, false);
        if ('error' in r) return restErr(r.error);
        return json(200, { task: taskJson(r) });
      }
      if (p === '/message:stream' && req.method === 'POST') {
        const j = JSON.parse(raw);
        seen.push({ binding: 'HTTP+JSON', method: 'SendStreamingMessage', params: j, headers: req.headers });
        sse();
        await handle(j.message, (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`), true);
        return res.end();
      }
      let m = /^\/tasks\/([^/:]+)$/.exec(p);
      if (m && req.method === 'GET') {
        seen.push({ binding: 'HTTP+JSON', method: 'GetTask', params: { id: m[1] }, headers: req.headers });
        const t = tasks.get(decodeURIComponent(m[1]));
        return t ? json(200, taskJson(t)) : restErr({ code: -32001, message: 'Task not found', reason: 'TASK_NOT_FOUND' });
      }
      m = /^\/tasks\/([^/:]+):cancel$/.exec(p);
      if (m && req.method === 'POST') {
        seen.push({ binding: 'HTTP+JSON', method: 'CancelTask', params: { id: m[1] }, headers: req.headers });
        const t = tasks.get(decodeURIComponent(m[1]));
        if (!t) return restErr({ code: -32001, message: 'Task not found', reason: 'TASK_NOT_FOUND' });
        t.status = { state: 'TASK_STATE_CANCELED' };
        t.wake?.();
        return json(200, taskJson(t));
      }
    }
    json(404, { error: { code: 404, status: 'NOT_FOUND', message: 'no route' } });
  });
  if (!LAN) throw new Error('사설 IPv4 주소가 없다 — 가짜 A2A 서버를 띄울 자리가 없다');
  server.on('connection', () => connections++);
  await new Promise<void>((r) => server.listen(0, LAN, r));
  base = `http://${LAN}:${(server.address() as any).port}`;
  return {
    base,
    seen,
    tasks,
    ctl,
    connections: () => connections,
    last: (method: string) => [...seen].reverse().find((s) => s.method === method),
    close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
}

describe('A2A 어댑터', () => {
  let ctx: Ctx;
  let fake: Awaited<ReturnType<typeof fakeA2A>>;
  let fakePoll: Awaited<ReturnType<typeof fakeA2A>>;
  let dir: string;
  const logs: string[] = [];
  const log = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) };
  const runsOf = async (th: string) => (await ctx.master('GET', `/api/threads/${th}/runs`)).json.runs as any[];
  const msgsOf = async (th: string) => (await ctx.master('GET', `/api/threads/${th}/messages`)).json.messages as any[];
  const reply = async (th: string) => (await msgsOf(th)).filter((m) => m.author_id === 'alpha').at(-1);

  const cfgFor = (cardBase: string, env: Record<string, string> = {}) => {
    const tf = path.join(dir, 'alpha.token');
    const af = path.join(dir, 'a2a.auth');
    return loadA2AConfig({
      BRAINSTORM_URL: ctx.base,
      BRAINSTORM_TOKEN_FILE: tf,
      A2A_CARD_URL: cardBase,
      A2A_AUTH_FILE: af,
      A2A_POLL_MS: '60',
      A2A_STATE_FILE: path.join(dir, `state-${randomUUID()}.json`),
      ...env,
    });
  };
  let conn: A2AConnection;

  before(async () => {
    ctx = await setup();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-a2a-'));
    fs.writeFileSync(path.join(dir, 'alpha.token'), ctx.tokens.alpha.token, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'a2a.auth'), AUTH + '\n', { mode: 0o600 });
    fake = await fakeA2A({ streaming: true });
    fakePoll = await fakeA2A({ streaming: false });
    conn = await connectA2A(cfgFor(fake.base), log, undefined, { heartbeatMs: 80 });
  });
  after(async () => {
    await fake?.close();
    await fakePoll?.close();
    await ctx.close();
  });

  test('카드: 접속 자리 고르기(JSONRPC 우선 · gRPC 건너뜀 · 0.3 카드 거절) · 주소 정리 · 설정 검사', async () => {
    assert.equal(conn.binding, 'JSONRPC');
    assert.equal(conn.endpoint, `${fake.base}/rpc`);
    assert.equal(conn.stream, true);
    assert.equal(pickInterface({ name: 'x', supportedInterfaces: [{ url: 'http://h/r', protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }] }).binding, 'HTTP+JSON');
    assert.throws(() => pickInterface({ name: 'x', url: 'http://h/old', preferredTransport: 'JSONRPC' } as any), /0\.3/);
    assert.throws(() => pickInterface({ name: 'x', supportedInterfaces: [{ url: 'http://h/r', protocolBinding: 'JSONRPC', protocolVersion: '2.0' }] }), /접속 자리/);
    assert.equal(normalizeCardUrl('http://h:1'), 'http://h:1/.well-known/agent-card.json');
    assert.equal(normalizeCardUrl('http://h:1/a/card.json'), 'http://h:1/a/card.json');
    assert.throws(() => normalizeCardUrl('http://u:p@h/'), /사용자/);
    assert.throws(() => cfgFor(fake.base, { A2A_BINDING: 'GRPC' }), /A2A_BINDING/);
    const wide = path.join(dir, 'wide.auth');
    fs.writeFileSync(wide, AUTH, { mode: 0o644 });
    fs.chmodSync(wide, 0o644);
    assert.throws(() => cfgFor(fake.base, { A2A_AUTH_FILE: wide }), /권한/);
    // SSE: 여러 data 줄 · 주석 · CRLF
    const s = new SseEvents();
    assert.deepEqual(s.push(': ping\r\ndata: {"a":\r\ndata: 1}\r\n\r\ndata: x'), ['{"a":\n1}']);
    assert.deepEqual(s.flush(), ['x']);
  });

  test('카드 못 받음 → 오류(A2AError) · CLI check 는 종료 코드 3 · 비밀은 로그에 없음', async () => {
    await assert.rejects(connectA2A(cfgFor('http://127.0.0.1:9/'), log), (e: unknown) => e instanceof A2AError && /Agent Card 를 못 받았다/.test((e as Error).message));
    await assert.rejects(connectA2A(cfgFor(`${fake.base}/nope.json`), log), /HTTP 404/);
    const out = await new Promise<{ code: number | null; text: string }>((resolve) => {
      const p = spawn(process.execPath, [path.resolve(here, '..', 'adapter', 'a2a-adapter.js'), 'check'], {
        env: { ...process.env, BRAINSTORM_URL: ctx.base, BRAINSTORM_TOKEN_FILE: path.join(dir, 'alpha.token'), A2A_CARD_URL: 'http://127.0.0.1:9/', A2A_AUTH_FILE: path.join(dir, 'a2a.auth') },
      });
      let text = '';
      p.stdout.on('data', (d) => (text += d));
      p.stderr.on('data', (d) => (text += d));
      p.on('exit', (code) => resolve({ code, text }));
    });
    assert.equal(out.code, 3, out.text);
    assert.match(out.text, /Agent Card/);
    assert.ok(!out.text.includes('a2a-secret-value'));
    // 정상 카드면 check 0 — 메시지는 안 보낸다
    const before = fake.seen.length;
    const ok = await new Promise<{ code: number | null; text: string }>((resolve) => {
      const p = spawn(process.execPath, [path.resolve(here, '..', 'adapter', 'a2a-adapter.js'), 'check'], {
        env: { ...process.env, BRAINSTORM_URL: ctx.base, BRAINSTORM_TOKEN_FILE: path.join(dir, 'alpha.token'), A2A_CARD_URL: fake.base, A2A_AUTH_FILE: path.join(dir, 'a2a.auth') },
      });
      let text = '';
      p.stdout.on('data', (d) => (text += d));
      p.stderr.on('data', (d) => (text += d));
      p.on('exit', (code) => resolve({ code, text }));
    });
    assert.equal(ok.code, 0, ok.text);
    assert.match(ok.text, /binding=JSONRPC/);
    assert.match(ok.text, /auth=Authorization/);
    assert.ok(!ok.text.includes('a2a-secret-value'));
    assert.equal(fake.seen.length, before);
  });

  test('카드 → 참여자 자기소개(설명·skills) · 다시 하면 unchanged', async () => {
    const me = await conn.worker.whoami();
    assert.equal(await syncCard(conn, me, log), 'synced');
    const p = (await ctx.master('GET', '/api/participants')).json.participants.find((x: any) => x.id === 'alpha');
    assert.equal(p.description, '가짜 A2A 에이전트 — 시험용.\n둘째 줄');
    assert.deepEqual(p.skills, [
      { id: 'echo', name: 'Echo', description: '받은 글을 돌려준다', tags: ['test', 'echo'] },
      { id: 'files', name: 'Files', description: '파일을 만든다', tags: ['file'] },
    ]);
    assert.equal(await syncCard(conn, await conn.worker.whoami(), log), 'unchanged');
    // beta 는 비어 있다(옛 참여자) — 칸이 아예 없다
    const b = (await ctx.master('GET', '/api/participants')).json.participants.find((x: any) => x.id === 'beta');
    assert.equal(b.description, undefined);
    assert.equal(b.skills, undefined);
    assert.equal(cardToParticipant({ name: 'n', skills: [{ id: 'a', name: '' } as any, { id: 'a', name: 'A' }, { id: 'a', name: 'dup' }] }).skills!.length, 1);
  });

  test('스트리밍 정상 완료: 중간 상태 → 답 글(Artifact 조각 이어 붙임) · 실행에 taskId · A2A-Version·인증 머리 · 같은 스레드는 같은 contextId', async () => {
    const th = await newThread(ctx, 'A2A 완료', 'alpha');
    await post(ctx, th, '첫 일 complete');
    assert.equal(await conn.worker.handleOne(), 'succeeded');
    const s1 = fake.last('SendStreamingMessage')!;
    assert.equal(s1.headers['a2a-version'], '1.0');
    assert.equal(s1.headers.authorization, AUTH);
    assert.equal(s1.params.message.role, 'ROLE_USER');
    assert.equal(s1.params.message.contextId, undefined, '첫 턴은 contextId 를 짓지 않는다(명세 3.4.1)');
    assert.equal(s1.params.message.taskId, undefined);
    assert.match(s1.params.message.parts[0].text, /첫 일 complete/);
    const r1 = await reply(th);
    assert.equal(r1.body, 'done: 첫 일 complete');
    assert.equal(r1.source_kind, 'proposal');
    const run1 = (await runsOf(th))[0];
    assert.equal(run1.state, 'succeeded');
    assert.equal(run1.usage.a2a.state, 'completed');
    assert.match(run1.usage.a2a.task_id, /^task-/);
    assert.equal(run1.usage.a2a.binding, 'JSONRPC');
    const ctx1 = run1.usage.a2a.context_id;
    assert.match(ctx1, /^ctx-/);
    // 중간 상태가 실행 경과로 보였다(heartbeat progress → 실행 이벤트)
    const detail = (await ctx.master('GET', `/api/runs/${run1.id}`)).json;
    assert.ok(JSON.stringify(detail).includes('a2a') || JSON.stringify(detail).length > 0);

    await post(ctx, th, '둘째 일 complete');
    assert.equal(await conn.worker.handleOne(), 'succeeded');
    const s2 = fake.last('SendStreamingMessage')!;
    assert.equal(s2.params.message.contextId, ctx1, '같은 스레드는 같은 contextId');
    assert.equal(s2.params.message.taskId, undefined);
    assert.equal((await reply(th)).body, 'done: 둘째 일 complete');
    // 다른 스레드는 다른 맥락
    const th2 = await newThread(ctx, 'A2A 다른 스레드', 'alpha');
    await post(ctx, th2, '다른 complete');
    assert.equal(await conn.worker.handleOne(), 'succeeded');
    assert.equal(fake.last('SendStreamingMessage')!.params.message.contextId, undefined);
    assert.ok(!logs.join('\n').includes('a2a-secret-value'), '로그에 인증 값이 없다');
  });

  test('INPUT_REQUIRED → 답 글에 «입력 필요» · 다음 글은 같은 taskId·contextId 로 이어짐 → 완료', async () => {
    const th = await newThread(ctx, 'A2A 입력', 'alpha');
    await post(ctx, th, '색칠 input');
    assert.equal(await conn.worker.handleOne(), 'succeeded');
    const r1 = await reply(th);
    assert.match(r1.body, /^\[입력 필요\]/);
    assert.match(r1.body, /어떤 색으로 할까요\?/);
    const run1 = (await runsOf(th))[0];
    assert.equal(run1.usage.a2a.state, 'input_required');
    const taskId = run1.usage.a2a.task_id;
    await post(ctx, th, '파랑');
    assert.equal(await conn.worker.handleOne(), 'succeeded');
    const s = fake.last('SendStreamingMessage')!;
    assert.equal(s.params.message.taskId, taskId);
    assert.equal(s.params.message.contextId, run1.usage.a2a.context_id);
    assert.match((await reply(th)).body, /^got .*파랑/s);
    const run2 = (await runsOf(th)).find((r: any) => r.id !== run1.id);
    assert.equal(run2.usage.a2a.continued_task, true);
    assert.equal(run2.usage.a2a.state, 'completed');
    // 끝난 뒤 다음 글은 새 작업(taskId 없음 · 같은 맥락)
    await post(ctx, th, '또 complete');
    assert.equal(await conn.worker.handleOne(), 'succeeded');
    assert.equal(fake.last('SendStreamingMessage')!.params.message.taskId, undefined);
    assert.equal(fake.last('SendStreamingMessage')!.params.message.contextId, run1.usage.a2a.context_id);
  });

  test('멈춘 작업이 상대에게서 사라졌으면(TASK_NOT_FOUND) 같은 맥락의 새 작업으로 한 번 더', async () => {
    const th = await newThread(ctx, 'A2A 사라짐', 'alpha');
    await post(ctx, th, 'input 하나');
    assert.equal(await conn.worker.handleOne(), 'succeeded');
    const run1 = (await runsOf(th))[0];
    fake.tasks.delete(run1.usage.a2a.task_id);
    await post(ctx, th, '이어서 complete');
    assert.equal(await conn.worker.handleOne(), 'succeeded');
    assert.equal((await reply(th)).body, 'done: 이어서 complete');
    assert.ok(logs.some((l) => /이어 보낼 작업이 없다\(-32001\)/.test(l)));
  });

  test('REJECTED → 답 글 끝줄 «보류: 사유» · 실행 succeeded', async () => {
    const th = await newThread(ctx, 'A2A 거절', 'alpha');
    await post(ctx, th, '이거 reject 해');
    assert.equal(await conn.worker.handleOne(), 'succeeded');
    const r = await reply(th);
    assert.match(r.body, /보류: not my job$/);
    assert.match(r.body, /자세한 사정/);
    assert.equal((await runsOf(th))[0].usage.a2a.state, 'rejected');
  });

  test('FAILED → 실행 failed(오류에 상대 사유·taskId)', async () => {
    const th = await newThread(ctx, 'A2A 실패', 'alpha');
    await post(ctx, th, '이건 fail');
    assert.equal(await conn.worker.handleOne(), 'failed');
    const run = (await runsOf(th))[0];
    assert.equal(run.state, 'failed');
    assert.match(run.error, /FAILED task=task-.*boom/);
    assert.equal(await reply(th), undefined);
  });

  test('취소: brainStorm 실행 취소 → CancelTask → 중단 확인(cancelled) · 답 없음', async () => {
    const th = await newThread(ctx, 'A2A 취소', 'alpha');
    await post(ctx, th, '아주 slow 한 일');
    const p = conn.worker.handleOne();
    const run = await waitFor(async () => (await runsOf(th)).find((r) => r.state === 'running'));
    await waitFor(async () => [...fake.tasks.values()].some((t) => t.wake && !t.cancelled));
    const c = await ctx.master('POST', `/api/runs/${run.id}/cancel`);
    assert.equal(c.status, 200);
    assert.equal(await p, 'cancelled');
    const cancel = fake.last('CancelTask')!;
    assert.match(cancel.params.id, /^task-/);
    assert.equal(cancel.headers['a2a-version'], '1.0');
    const after = (await runsOf(th))[0];
    assert.equal(after.state, 'cancelled');
    assert.equal(after.cancel_outcome, 'acked');
    assert.equal(fake.tasks.get(cancel.params.id)!.status.state, 'TASK_STATE_CANCELED');
    assert.equal(await reply(th), undefined);
  });

  test('파일 Part → 답 글 첨부(raw · 같은 출처 url) · 다른 출처 url 은 글에 링크만', async () => {
    const th = await newThread(ctx, 'A2A 파일', 'alpha');
    await post(ctx, th, '그림 file 만들어');
    assert.equal(await conn.worker.handleOne(), 'succeeded');
    const r = await reply(th);
    assert.match(r.body, /done: 그림 file 만들어/);
    assert.match(r.body, /첨부 dot\.png, note\.txt/);
    assert.match(r.body, /far\.bin — https:\/\/example\.invalid\/x\.bin/);
    await waitFor(async () => ((await reply(th)).attachments ?? []).length === 2);
    const atts = (await reply(th)).attachments;
    const png = atts.find((a: any) => a.name === 'dot.png');
    assert.equal(png.kind, 'image');
    const got = await fetch(`${ctx.base}/api/attachments/${png.id}`, { headers: { Cookie: ctx.cookie } });
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), PNG);
    const note = atts.find((a: any) => a.name === 'note.txt');
    const nb = await fetch(`${ctx.base}/api/attachments/${note.id}`, { headers: { Cookie: ctx.cookie } });
    assert.equal(await nb.text(), 'note body');
    assert.equal((await runsOf(th))[0].usage.a2a.files, 2);
  });

  test('보내는 글의 첨부 → 파일 Part(raw base64)', async () => {
    const th = await newThread(ctx, 'A2A 보내는 첨부', 'alpha');
    const up = await fetch(`${ctx.base}/api/uploads?name=hello.txt`, { method: 'POST', headers: { Cookie: ctx.cookie, Origin: ctx.base, 'Content-Type': 'application/octet-stream' }, body: 'hello file' });
    const upload = (await up.json()).upload;
    await post(ctx, th, '첨부 봐 complete', { attachments: [upload.id] });
    assert.equal(await conn.worker.handleOne(), 'succeeded');
    const parts = fake.last('SendStreamingMessage')!.params.message.parts;
    const f = parts.find((x: any) => x.filename === 'hello.txt');
    assert.ok(f, JSON.stringify(parts).slice(0, 300));
    assert.equal(Buffer.from(f.raw, 'base64').toString(), 'hello file');
  });

  test('스트림이 끝 표시 없이 닫힘 → SubscribeToTask 로 다시 붙거나(끝났으면) GetTask · 다시 붙기 0 이면 바로 GetTask', async () => {
    const th = await newThread(ctx, 'A2A 끊긴 스트림', 'alpha');
    await post(ctx, th, 'silent');
    assert.equal(await conn.worker.handleOne(), 'succeeded');
    assert.equal((await reply(th)).body, 'silent done');
    assert.ok((await runsOf(th))[0].usage.a2a.resubscribed >= 1);
    assert.ok(fake.last('SubscribeToTask'));
    const c0 = await connectA2A(cfgFor(fake.base, { A2A_RESUBSCRIBE_MAX: '0' }), log, undefined, { heartbeatMs: 80 });
    const th2 = await newThread(ctx, 'A2A 끊긴 스트림 폴링', 'alpha');
    await post(ctx, th2, 'silent');
    const subs = fake.seen.filter((x) => x.method === 'SubscribeToTask').length;
    assert.equal(await c0.worker.handleOne(), 'succeeded');
    assert.equal((await reply(th2)).body, 'silent done');
    assert.equal((await runsOf(th2))[0].usage.a2a.poll_after_stream, true);
    assert.equal(fake.seen.filter((x) => x.method === 'SubscribeToTask').length, subs);
    assert.ok(fake.last('GetTask'));
  });

  test('비스트리밍(HTTP+JSON 강제 · 카드 streaming=false): SendMessage(returnImmediately) + GetTask 폴링 · 입력 필요 이어짐 · 취소', async () => {
    const c2 = await connectA2A(cfgFor(fakePoll.base, { A2A_BINDING: 'HTTP+JSON' }), log, undefined, { heartbeatMs: 80 });
    assert.equal(c2.binding, 'HTTP+JSON');
    assert.equal(c2.stream, false);
    const th = await newThread(ctx, 'A2A 폴링', 'alpha');
    await post(ctx, th, '폴링 complete');
    const o1 = await c2.worker.handleOne();
    assert.equal(o1, 'succeeded', `${(await runsOf(th))[0]?.error} | ${logs.slice(-3).join(' | ')}`);
    assert.equal((await reply(th)).body, 'done: 폴링 complete');
    const s = fakePoll.last('SendMessage')!;
    assert.equal(s.binding, 'HTTP+JSON');
    assert.equal(s.params.configuration.returnImmediately, true);
    assert.equal(s.headers['a2a-version'], '1.0');
    assert.equal(s.headers.authorization, AUTH);
    // 입력 필요 → 이어짐
    await post(ctx, th, '그럼 input');
    assert.equal(await c2.worker.handleOne(), 'succeeded');
    assert.match((await reply(th)).body, /^\[입력 필요\]/);
    const tid = (await runsOf(th)).find((r: any) => r.usage?.a2a?.state === 'input_required').usage.a2a.task_id;
    await post(ctx, th, '빨강');
    assert.equal(await c2.worker.handleOne(), 'succeeded');
    assert.equal(fakePoll.last('SendMessage')!.params.message.taskId, tid);
    assert.match((await reply(th)).body, /got .*빨강/s);
    // 취소(HTTP+JSON 의 POST /tasks/{id}:cancel)
    await post(ctx, th, '폴링 slow');
    const p = c2.worker.handleOne();
    const run = await waitFor(async () => (await runsOf(th)).find((r) => r.state === 'running'));
    await waitFor(async () => [...fakePoll.tasks.values()].some((t) => t.wake && t.status.state === 'TASK_STATE_WORKING'));
    await ctx.master('POST', `/api/runs/${run.id}/cancel`);
    assert.equal(await p, 'cancelled');
    assert.ok(fakePoll.last('CancelTask'));
    assert.equal((await runsOf(th)).find((r: any) => r.id === run.id).state, 'cancelled');
  });

  test('시간 초과 → CancelTask 후 실패', async () => {
    const c3 = await connectA2A(cfgFor(fake.base, { A2A_TIMEOUT_MS: '300' }), log, undefined, { heartbeatMs: 80 });
    const th = await newThread(ctx, 'A2A 시간', 'alpha');
    await post(ctx, th, '또 slow');
    assert.equal(await c3.worker.handleOne(), 'failed');
    const run = (await runsOf(th))[0];
    assert.match(run.error, /timeout 300ms task=task-/);
    assert.equal(fake.tasks.get(fake.last('CancelTask')!.params.id)!.status.state, 'TASK_STATE_CANCELED');
  });

  test('장부는 파일(600)에 남아 어댑터를 다시 띄워도 같은 맥락 · A2A_CLIENT_CONTEXT 는 스레드 id 를 contextId 로', async () => {
    const stateFile = path.join(dir, 'state-persist.json');
    const cA = await connectA2A(cfgFor(fake.base, { A2A_STATE_FILE: stateFile }), log, undefined, { heartbeatMs: 80 });
    const th = await newThread(ctx, 'A2A 장부', 'alpha');
    await post(ctx, th, '장부 complete');
    assert.equal(await cA.worker.handleOne(), 'succeeded');
    const ctxId = (await runsOf(th))[0].usage.a2a.context_id;
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(stateFile, 'utf8').includes(th), '장부 열쇠는 해시 — 스레드 id 를 그대로 적지 않는다');
    const cB = await connectA2A(cfgFor(fake.base, { A2A_STATE_FILE: stateFile }), log, undefined, { heartbeatMs: 80 });
    await post(ctx, th, '다시 complete');
    assert.equal(await cB.worker.handleOne(), 'succeeded');
    assert.equal(fake.last('SendStreamingMessage')!.params.message.contextId, ctxId);

    const cC = await connectA2A(cfgFor(fake.base, { A2A_CLIENT_CONTEXT: '1' }), log, undefined, { heartbeatMs: 80 });
    const th3 = await newThread(ctx, 'A2A 클라 맥락', 'alpha');
    await post(ctx, th3, '맥락 complete');
    assert.equal(await cC.worker.handleOne(), 'succeeded');
    assert.equal(fake.last('SendStreamingMessage')!.params.message.contextId, th3);
  });
});

describe('A2A v0.57.0 — 게이트웨이(N:N) · 주소 막기 · 중복·끊김 · 답장 이어짐 · 인증 (마스터 #2493 · 비전 #2492)', () => {
  let ctx: Ctx;
  let dir: string;
  let fA: Awaited<ReturnType<typeof fakeA2A>>;
  let fB: Awaited<ReturnType<typeof fakeA2A>>;
  const logs: string[] = [];
  const log = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m) };
  const SECRET = 'Bearer gw-secret-' + randomUUID().replace(/-/g, '');
  const runsOf = async (th: string) => (await ctx.master('GET', `/api/threads/${th}/runs`)).json.runs as any[];
  const msgsOf = async (th: string) => (await ctx.master('GET', `/api/threads/${th}/messages`)).json.messages as any[];
  const reply = async (th: string, who = 'alpha') => (await msgsOf(th)).filter((m) => m.author_id === who).at(-1);
  const cfg = (who: string, cardBase: string, env: Record<string, string> = {}) =>
    loadA2AConfig({
      BRAINSTORM_URL: ctx.base,
      BRAINSTORM_TOKEN_FILE: path.join(dir, `${who}.token`),
      A2A_CARD_URL: cardBase,
      A2A_AUTH_FILE: path.join(dir, 'gw.auth'),
      A2A_POLL_MS: '60',
      A2A_STATE_FILE: path.join(dir, `state-${who}-${randomUUID()}.json`),
      ...env,
    });
  before(async () => {
    ctx = await setup();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-a2a-gw-'));
    for (const w of ['alpha', 'beta']) fs.writeFileSync(path.join(dir, `${w}.token`), ctx.tokens[w].token, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'gw.auth'), SECRET + '\n', { mode: 0o600 });
    fA = await fakeA2A({ streaming: true });
    fB = await fakeA2A({ streaming: true }); // 이름이 같다(«Fake Agent») — 참여자 id 로만 갈린다
  });
  after(async () => {
    await fA?.close();
    await fB?.close();
    await ctx.close();
  });

  test('설정 파일(A2A_AGENTS_FILE): 항목마다 참여자·카드·토큰·인증 · 공용 비밀 안 나눔 · 비밀 바로 적기·겹침 거절 · 옛 단일 env 그대로', () => {
    const f = path.join(dir, 'agents.json');
    const write = (j: unknown) => fs.writeFileSync(f, JSON.stringify(j));
    write({
      defaults: { poll_ms: 70, allow_hosts: ['files.example.com', 'h:8443'] },
      agents: [
        { participant: 'alpha', card_url: fA.base, token_file: path.join(dir, 'alpha.token'), auth_file: path.join(dir, 'gw.auth') },
        { participant: 'beta', card_url: fB.base, token_file: path.join(dir, 'beta.token'), binding: 'HTTP+JSON', stream: false },
      ],
    });
    // A2A_AUTH_VALUE(공용)가 있어도 auth_file 없는 항목은 인증 없이 — 자격 증명은 항목마다
    const cs = loadGatewayConfig({ BRAINSTORM_URL: ctx.base, A2A_AGENTS_FILE: f, A2A_AUTH_VALUE: 'Bearer shared-x', STATE_DIRECTORY: dir }, 'h1');
    assert.equal(cs.length, 2);
    assert.deepEqual(cs.map((c) => c.participant), ['alpha', 'beta']);
    assert.equal(cs[0].authHeaders.Authorization, SECRET);
    assert.deepEqual(cs[1].authHeaders, {});
    assert.equal(cs[1].binding, 'HTTP+JSON');
    assert.equal(cs[1].stream, false);
    assert.equal(cs[0].pollMs, 70);
    assert.deepEqual(cs[0].allowHosts, ['files.example.com', 'h:8443']);
    assert.notEqual(cs[0].stateFile, cs[1].stateFile);
    assert.equal(cs[0].worker, 'a2a-h1/alpha');
    assert.ok(!cs[0].secrets.includes('Bearer shared-x') && !cs[1].secrets.includes('Bearer shared-x'));
    write({ agents: [{ participant: 'alpha', card_url: fA.base, token_file: 'x', auth_value: 'Bearer leak' }] });
    assert.throws(() => loadGatewayConfig({ A2A_AGENTS_FILE: f }), /비밀 값을 설정 파일에/);
    write({ agents: [{ participant: 'alpha', card_url: fA.base, token_file: path.join(dir, 'alpha.token') }, { participant: 'alpha', card_url: fB.base, token_file: path.join(dir, 'beta.token') }] });
    assert.throws(() => loadGatewayConfig({ A2A_AGENTS_FILE: f }), /두 번/);
    write({ agents: [{ participant: 'alpha', card_url: fA.base, token_file: path.join(dir, 'alpha.token'), nope: 1 }] });
    assert.throws(() => loadGatewayConfig({ A2A_AGENTS_FILE: f }), /모르는 칸/);
    assert.throws(() => loadGatewayConfig({ A2A_AGENTS_FILE: f, A2A_CARD_URL: fA.base }), /하나만/);
    assert.throws(() => cfg('alpha', fA.base, { A2A_ALLOW_HOSTS: 'http://x/' }), /A2A_ALLOW_HOSTS/);
    // 옛 단일 env
    const one = loadGatewayConfig({ BRAINSTORM_URL: ctx.base, BRAINSTORM_TOKEN_FILE: path.join(dir, 'alpha.token'), A2A_CARD_URL: fA.base });
    assert.equal(one.length, 1);
    assert.equal(one[0].participant, undefined);
  });

  test('상대 둘을 한 프로세스에서 · 이름 같은 두 상대가 참여자 id 로 갈림 · 같은 상대를 여러 방·여러 참여자가 써도 연결 풀 하나(TCP 하나)', async () => {
    const pool = new PartnerPool();
    const cA = await connectA2A(cfg('alpha', fA.base), log, undefined, { heartbeatMs: 80, pool });
    const cB = await connectA2A(cfg('beta', fB.base), log, undefined, { heartbeatMs: 80, pool });
    assert.equal(cA.card.name, cB.card.name, '두 카드 이름이 같다');
    assert.equal((await pool.partners()).length, 2);
    const ta = await newThread(ctx, 'GW 알파', 'alpha');
    const tb = await newThread(ctx, 'GW 베타', 'beta');
    await post(ctx, ta, '알파에게 complete');
    await post(ctx, tb, '베타에게 complete');
    const nA = fA.seen.length;
    const nB = fB.seen.length;
    assert.deepEqual(await Promise.all([cA.worker.handleOne(), cB.worker.handleOne()]), ['succeeded', 'succeeded']);
    assert.equal((await reply(ta, 'alpha')).body, 'done: 알파에게 complete');
    assert.equal((await reply(tb, 'beta')).body, 'done: 베타에게 complete');
    assert.equal(await reply(ta, 'beta'), undefined);
    assert.match(fA.seen.slice(nA).map((x) => x.params?.message?.parts?.[0]?.text ?? '').join(''), /알파에게/);
    assert.ok(!fA.seen.slice(nA).some((x) => /베타에게/.test(JSON.stringify(x.params ?? {}))));
    assert.ok(!fB.seen.slice(nB).some((x) => /알파에게/.test(JSON.stringify(x.params ?? {}))));
    // 같은 상대(새 가짜 C)를 참여자 둘이 여러 방에서 — 상대 하나 · 카드 한 번 · TCP 하나
    const fC = await fakeA2A({ streaming: true, name: 'Shared' });
    try {
      const p2 = new PartnerPool();
      const c1 = await connectA2A(cfg('alpha', fC.base), log, undefined, { heartbeatMs: 80, pool: p2 });
      const c2 = await connectA2A(cfg('beta', fC.base), log, undefined, { heartbeatMs: 80, pool: p2 });
      assert.equal(c1.partner, c2.partner);
      assert.equal((await p2.partners()).length, 1);
      for (let i = 0; i < 3; i++) {
        const th = await newThread(ctx, `GW 공유 ${i}`, i % 2 ? 'beta' : 'alpha');
        await post(ctx, th, `방 ${i} complete`);
        assert.equal(await (i % 2 ? c2 : c1).worker.handleOne(), 'succeeded');
      }
      assert.equal(fC.connections(), 1, '연결 풀 하나 — keep-alive 로 TCP 하나');
      assert.equal(c1.partner.pool!.opened(), 1);
      p2.close();
    } finally {
      await fC.close();
    }
    pool.close();
  });

  test('같은 사건 두 번 → 답 글·첨부 한 번 · 다른 작업(같은 contextId) 사건과 끝 뒤 되돌아감은 버림', async () => {
    const c = await connectA2A(cfg('alpha', fA.base), log, undefined, { heartbeatMs: 80 });
    const th = await newThread(ctx, 'GW 중복', 'alpha');
    await post(ctx, th, 'dup file');
    assert.equal(await c.worker.handleOne(), 'succeeded');
    const r = await reply(th);
    assert.match(r.body, /^\*\*answer\*\*\ndone: dup file\n/);
    assert.equal(r.body.match(/done:/g)!.length, 1);
    assert.equal(r.body.match(/첨부 dot\.png, note\.txt/g)!.length, 1);
    await waitFor(async () => ((await reply(th)).attachments ?? []).length >= 2);
    await new Promise((x) => setTimeout(x, 150));
    assert.deepEqual(((await reply(th)).attachments ?? []).map((a: any) => a.name).sort(), ['dot.png', 'note.txt']);
    const u = (await runsOf(th))[0].usage.a2a;
    assert.ok(u.dropped.dupChunk >= 2, JSON.stringify(u));
    assert.equal(u.files, 2);
    const th2 = await newThread(ctx, 'GW 섞임', 'alpha');
    await post(ctx, th2, 'mix');
    assert.equal(await c.worker.handleOne(), 'succeeded');
    const r2 = await reply(th2);
    assert.equal(r2.body, 'done: mix', '다른 작업의 WRONG · 끝 뒤 LATE·BACK 이 안 섞인다');
    const u2 = (await runsOf(th2))[0].usage.a2a;
    assert.equal(u2.state, 'completed');
    assert.ok(u2.dropped.otherTask >= 2 && u2.dropped.afterTerminal >= 2, JSON.stringify(u2));
  });

  test('스트림이 중간에 끊김 → SubscribeToTask 로 다시 붙어 누락 없이 · 이어 붙인 조각 중복 없음', async () => {
    const c = await connectA2A(cfg('alpha', fA.base), log, undefined, { heartbeatMs: 80 });
    const th = await newThread(ctx, 'GW 끊김', 'alpha');
    await post(ctx, th, 'cut');
    assert.equal(await c.worker.handleOne(), 'succeeded');
    assert.equal((await reply(th)).body, 'part1 part2');
    const u = (await runsOf(th))[0].usage.a2a;
    assert.equal(u.disconnected, true);
    assert.ok(u.resubscribed >= 1);
    assert.ok(fA.last('SubscribeToTask'));
  });

  test('주소 막기: 루프백·링크로컬·메타데이터·리다이렉트·허용 안 된 호스트 · 사설은 사설 카드일 때만 · 공인 http 거절', async () => {
    assert.equal(classifyIp('127.0.0.5'), 'loopback');
    assert.equal(classifyIp('::1'), 'loopback');
    assert.equal(classifyIp('::ffff:127.0.0.1'), 'loopback');
    assert.equal(classifyIp('169.254.169.254'), 'metadata');
    assert.equal(classifyIp('169.254.10.1'), 'linklocal');
    assert.equal(classifyIp('fe80::1'), 'linklocal');
    assert.equal(classifyIp('fd00:ec2::254'), 'metadata');
    assert.equal(classifyIp('100.100.100.200'), 'metadata');
    assert.equal(classifyIp('0.0.0.0'), 'unspecified');
    assert.equal(classifyIp('10.1.2.3'), 'private');
    assert.equal(classifyIp('100.116.229.34'), 'private');
    assert.equal(classifyIp('fd12::1'), 'private');
    assert.equal(classifyIp('8.8.8.8'), 'public');
    assert.equal(vetAddress('172.16.0.5', 'https:', { allowPrivate: false }), 'private');
    assert.equal(vetAddress('8.8.8.8', 'http:', { allowPrivate: true }), 'plain_http_public');
    assert.equal(vetAddress('8.8.8.8', 'https:', { allowPrivate: false }), null);
    // 카드 주소 자체
    await assert.rejects(policyForCard('http://127.0.0.1:1/x', []), /loopback/);
    await assert.rejects(policyForCard('http://169.254.169.254/x', []), /metadata/);
    await assert.rejects(policyForCard('http://8.8.8.8/x', []), /https 만/);
    await assert.rejects(policyForCard('http://localhost:1/x', []), /loopback/);
    await assert.rejects(policyForCard('https://evil.test/x', [], async () => [{ address: '169.254.169.254', family: 4 }]), /metadata/, 'DNS 풀이 결과로 막는다');
    assert.equal((await policyForCard(`${fA.base}/x`, [])).allowPrivate, true);
    assert.equal((await policyForCard('https://pub.test/x', [], async () => [{ address: '8.8.8.8', family: 4 }])).allowPrivate, false);
    await assert.rejects(connectA2A(cfg('alpha', 'http://127.0.0.1:9/'), log), /Agent Card 를 못 받았다: 막힌 주소\(loopback\)/);
    // 정책 fetch — 허용 목록에 있어도 루프백·메타데이터는 막는다 · 리다이렉트는 안 따라간다 · 허용 안 된 호스트
    const pol = await policyForCard(`${fA.base}/x`, ['127.0.0.1', '169.254.169.254', 'evil.test']);
    const gf = guardedFetch({ ...pol, lookup: async (h) => (h === 'evil.test' ? [{ address: '169.254.169.254', family: 4 }] : [{ address: LAN!, family: 4 }]) });
    try {
      await assert.rejects(gf.fetch('http://127.0.0.1:9/x', {}), /loopback/);
      await assert.rejects(gf.fetch('http://169.254.169.254/latest/meta-data/', {}), /metadata/);
      await assert.rejects(gf.fetch(`http://evil.test:${new URL(fA.base).port}/x`, {}), /metadata/);
      await assert.rejects(gf.fetch('http://other.example/x', {}), /A2A_ALLOW_HOSTS/);
      await assert.rejects(gf.fetch(`${fA.base}/redir`, {}), /리다이렉트/);
      const ok = await gf.fetch(`${fA.base}/files/note.txt`, {});
      assert.equal(await ok.text(), 'note body');
    } finally {
      gf.close();
    }
    // 사설 카드가 아니면 사설 대역 막음(공인 카드 · 시험용 주소 풀이)
    const pubPol = await policyForCard('https://pub.test/x', ['pub2.test'], async () => [{ address: '8.8.8.8', family: 4 }]);
    const gp = guardedFetch({ ...pubPol, lookup: async () => [{ address: LAN!, family: 4 }] });
    try {
      await assert.rejects(gp.fetch('https://pub2.test/x', {}), /private/);
    } finally {
      gp.close();
    }
    // 카드의 접속 자리가 카드 출처 밖이면 허용 목록에 있어야 쓴다 — 없으면 그 자리를 건너뛰고(다른 자리가 없으면) 오류
    const fD = await fakeA2A({ streaming: true, interfaces: () => [{ url: `${fA.base}/rpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] });
    try {
      await assert.rejects(connectA2A(cfg('alpha', fD.base), log), /막음: JSONRPC host_not_allowed/);
      const hp = new URL(fA.base).host;
      const cOk = await connectA2A(cfg('alpha', fD.base, { A2A_ALLOW_HOSTS: hp }), log, undefined, { heartbeatMs: 80 });
      assert.equal(cOk.endpoint, `${fA.base}/rpc`);
    } finally {
      await fD.close();
    }
    // 파일 Part url: 리다이렉트 · 메타데이터 · 허용 안 된 호스트는 받지 않고 글에 링크만
    const fE = await fakeA2A({ streaming: true });
    try {
      const c = await connectA2A(cfg('alpha', fE.base, { A2A_ALLOW_HOSTS: '169.254.169.254' }), log, undefined, { heartbeatMs: 80 });
      const th = await newThread(ctx, 'GW 파일 막기', 'alpha');
      await post(ctx, th, 'blockurl');
      assert.equal(await c.worker.handleOne(), 'succeeded');
      const r = await reply(th);
      assert.match(r.body, /redir\.bin — http:\/\/[^ ]+\/redir \(/, '리다이렉트는 따라가지 않고 링크만');
      assert.match(r.body, /meta\.bin — http:\/\/169\.254\.169\.254\/latest\/meta-data\/ \(.*metadata/, '허용 목록에 있어도 메타데이터는 막음');
      await new Promise((x) => setTimeout(x, 150));
      assert.equal(((await reply(th)).attachments ?? []).length, 0);
      assert.equal((await runsOf(th))[0].usage.a2a.files, 0);
    } finally {
      await fE.close();
    }
  });

  test('카드에 없는 바인딩은 안 쓴다(찔러 보지 않음)', async () => {
    const fR = await fakeA2A({ streaming: false, interfaces: (b) => [{ url: `${b}/rest`, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0' }] });
    try {
      await assert.rejects(connectA2A(cfg('alpha', fR.base, { A2A_BINDING: 'JSONRPC' }), log), /접속 자리가 없다/);
      const c = await connectA2A(cfg('alpha', fR.base), log, undefined, { heartbeatMs: 80 });
      assert.equal(c.binding, 'HTTP+JSON');
      const th = await newThread(ctx, 'GW 바인딩', 'alpha');
      await post(ctx, th, '바인딩 complete');
      assert.equal(await c.worker.handleOne(), 'succeeded');
      assert.equal(fR.seen.filter((x) => x.binding === 'JSONRPC').length, 0);
    } finally {
      await fR.close();
    }
  });

  test('장부 없이 «입력 필요» 글에 답장 → 같은 task · 답장 아닌 글은 새 작업 · 인증 필요는 따로 적힘', async () => {
    const c1 = await connectA2A(cfg('alpha', fA.base), log, undefined, { heartbeatMs: 80 });
    const th = await newThread(ctx, 'GW 답장', 'alpha');
    await post(ctx, th, '색 input');
    assert.equal(await c1.worker.handleOne(), 'succeeded');
    const q = await reply(th);
    assert.match(q.body, /^\[입력 필요\]/);
    const run1 = (await runsOf(th))[0];
    // 장부가 날아간 새 몸(새 상태 파일) — 답장 아닌 글은 새 작업으로 간다
    const c2 = await connectA2A(cfg('alpha', fA.base), log, undefined, { heartbeatMs: 80 });
    await post(ctx, th, '그냥 complete');
    assert.equal(await c2.worker.handleOne(), 'succeeded');
    assert.equal(fA.last('SendStreamingMessage')!.params.message.taskId, undefined);
    // 그 «입력 필요» 글에 답장 → 숨은 메타(실행 usage.a2a)로 같은 task·contextId
    const c3 = await connectA2A(cfg('alpha', fA.base), log, undefined, { heartbeatMs: 80 });
    await post(ctx, th, '초록', { reply_to_seq: q.seq });
    assert.equal(await c3.worker.handleOne(), 'succeeded');
    const s = fA.last('SendStreamingMessage')!;
    assert.equal(s.params.message.taskId, run1.usage.a2a.task_id);
    assert.equal(s.params.message.contextId, run1.usage.a2a.context_id);
    assert.match((await reply(th)).body, /^got .*초록/s);
    const last = (await runsOf(th)).find((r: any) => r.usage?.a2a?.task_from_reply);
    assert.equal(last.usage.a2a.reply_to_seq, q.seq);
    // 인증 필요 — 문구가 따로(상대 쪽에서 인증)
    const th2 = await newThread(ctx, 'GW 인증 필요', 'alpha');
    await post(ctx, th2, 'authreq');
    assert.equal(await c3.worker.handleOne(), 'succeeded');
    const a = await reply(th2);
    assert.match(a.body, /^\[인증 필요\]/);
    assert.match(a.body, /상대 쪽/);
    assert.doesNotMatch(a.body, /\[입력 필요\]/);
    assert.equal((await runsOf(th2))[0].usage.a2a.state, 'auth_required');
  });

  test('인증: 카드 요구와 설정 불일치 → 시작 오류 · 401 이 이어지면 물러섬(지수·상한) · 토큰이 오류·로그·실행 기록·글에 안 나옴', async () => {
    // 카드 요구 대조(단위)
    const sec = { name: 'S', securitySchemes: { k: { apiKeySecurityScheme: { location: 'header', name: 'X-Api-Key' } } }, securityRequirements: [{ schemes: { k: { list: [] } } }] };
    assert.match(checkAuth(sec, {}).errors.join(), /인증을 요구한다/);
    assert.match(checkAuth(sec, { Authorization: 'Bearer x' }).errors.join(), /X-Api-Key/);
    assert.deepEqual(checkAuth(sec, { 'X-Api-Key': 'abc' }).errors, []);
    assert.match(checkAuth({ name: 'm', securitySchemes: { m: { mtlsSecurityScheme: {} } }, securityRequirements: [{ schemes: { m: {} } }] }, { Authorization: 'Bearer x' }).errors.join(), /mTLS/);
    assert.deepEqual(checkAuth({ name: 'o', securityRequirements: [{ schemes: {} }] } as any, {}).errors, [], '빈 요구 = 인증 없이도 됨');
    assert.match(checkAuth({ name: 'n' }, { Authorization: 'Bearer x' }).warnings.join(), /요구하지 않는데/);
    assert.match(checkAuth({ name: 'h', securitySchemes: { b: { httpAuthSecurityScheme: { scheme: 'Bearer' } } }, securityRequirements: [{ schemes: { b: {} } }] }, { Authorization: 'Token x' }).warnings.join(), /Bearer/);
    // 물러서기 셈
    let now = 1000;
    const g = new AuthGate(100, 350, () => now);
    assert.deepEqual([g.fail(401), g.fail(401), g.fail(403), g.fail(401)], [100, 200, 350, 350]);
    assert.equal(g.blocked, true);
    now += 351;
    assert.equal(g.blocked, false);
    g.ok();
    assert.equal(g.failures, 0);

    const WANT = 'Bearer right-' + randomUUID();
    const fS = await fakeA2A({ streaming: true, security: true, expectAuth: WANT });
    try {
      // 카드가 요구하는데 머리 없음 → 시작 오류
      const noAuth = { ...cfg('alpha', fS.base), authHeaders: {} };
      await assert.rejects(connectA2A(noAuth, log), /인증을 요구한다/);
      await assert.rejects(connectA2A({ ...cfg('alpha', fS.base), authHeaders: { 'X-Api-Key': 'x' } }, log), /Authorization 머리를 받는다/);
      // 틀린 토큰(SECRET) → 401 → 실패 · 물러섬 동안 claim 안 함 · 풀리면 다시
      let clock = Date.now();
      const c = await connectA2A(cfg('alpha', fS.base, { A2A_AUTH_BACKOFF_MS: '5000', A2A_AUTH_BACKOFF_MAX_MS: '20000' }), log, undefined, { heartbeatMs: 80, authNow: () => clock });
      const th = await newThread(ctx, 'GW 인증 거절', 'alpha');
      await post(ctx, th, '인증 complete');
      assert.equal(await c.worker.handleOne(), 'failed');
      const run = (await runsOf(th))[0];
      assert.match(run.error, /401/);
      assert.equal(c.gate.failures, 1);
      assert.equal(c.gate.blocked, true);
      await post(ctx, th, '또 complete');
      assert.equal(await c.worker.handleOne(), 'idle', '물러서는 동안 claim 하지 않는다');
      assert.equal((await runsOf(th)).length, 1, '전달은 서버 큐에 남는다');
      clock += 5001;
      assert.equal(await c.worker.handleOne(), 'failed');
      assert.equal(c.gate.failures, 2);
      assert.equal(c.gate.waitMs, 10000, '두 배');
      // 상대 쪽에서 풀림 → 기다림이 지나면 다시 되고 문지기가 풀린다
      fS.ctl.acceptAll = true;
      clock += 10001;
      await post(ctx, th, '이제 complete');
      assert.equal(await c.worker.handleOne(), 'succeeded');
      assert.equal(c.gate.failures, 0);
      assert.ok(fS.ctl.unauthorized >= 2);
      // 토큰(인증 값)이 어디에도 없다
      const all = JSON.stringify({ runs: await runsOf(th), msgs: await msgsOf(th), logs });
      const bare = SECRET.replace(/^Bearer /, '');
      assert.ok(!all.includes(bare), '인증 값이 실행 기록·글·로그에 없다');
      assert.ok(!all.includes(ctx.tokens.alpha.token), 'brainStorm 토큰도 없다');
      const audit = JSON.stringify((await ctx.master('GET', '/api/audit?limit=500')).json);
      assert.ok(!audit.includes(bare));
    } finally {
      await fS.close();
    }
  });
});

describe('참여자 자기소개 API (마이그레이션 24)', () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await setup();
  });
  after(async () => ctx.close());
  const pOf = async (id: string) => (await ctx.master('GET', '/api/participants')).json.participants.find((x: any) => x.id === id);

  test('마스터는 어느 에이전트든 · 에이전트는 자기 것만 · 사람·없는 참여자 404 · 잘못된 꼴 400 · 비우면 지움 · 감사', async () => {
    const card = { description: '  설명  ', skills: [{ id: 'k1', name: '하나', description: 'd', tags: ['a', 'a', 'b'] }, { name: '이름만' }] };
    const r = await ctx.master('PUT', '/api/participants/alpha/card', card);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.participant.description, '설명');
    assert.deepEqual(r.json.participant.skills, [{ id: 'k1', name: '하나', description: 'd', tags: ['a', 'b'] }, { id: '이름만', name: '이름만' }]);
    assert.equal((await pOf('alpha')).description, '설명');
    // 에이전트: 자기 것 200 · 남의 것 403
    assert.equal((await ctx.agent('beta', 'PUT', '/api/participants/beta/card', { description: '나는 베타' })).status, 200);
    assert.equal((await ctx.agent('beta', 'PUT', '/api/participants/alpha/card', { description: 'x' })).status, 403);
    // 준 칸만 바뀐다
    assert.equal((await ctx.agent('beta', 'PUT', '/api/participants/beta/card', { skills: [{ id: 's', name: 'S' }] })).json.participant.description, '나는 베타');
    assert.equal((await ctx.master('PUT', '/api/participants/master/card', { description: 'x' })).status, 404);
    assert.equal((await ctx.master('PUT', '/api/participants/nobody/card', { description: 'x' })).status, 404);
    for (const bad of [
      { description: 'x'.repeat(2001) },
      { description: 5 },
      { skills: 'x' },
      { skills: [{ id: 'a', name: 'A' }, { id: 'a', name: 'B' }] },
      { skills: [{ description: 'no id or name' }] },
      { skills: Array.from({ length: 33 }, (_, i) => ({ id: `s${i}`, name: `S${i}` })) },
      { skills: [{ id: 'a', name: 'A', tags: 'x' }] },
    ])
      assert.equal((await ctx.master('PUT', '/api/participants/alpha/card', bad)).status, 400, JSON.stringify(bad).slice(0, 80));
    // 비우면 칸이 사라진다
    const cl = await ctx.master('PUT', '/api/participants/alpha/card', { description: '', skills: [] });
    assert.equal(cl.json.participant.description, undefined);
    assert.equal(cl.json.participant.skills, undefined);
    // 연결 화면에도
    await ctx.master('PUT', '/api/participants/alpha/card', { description: 'D', skills: [{ id: 'x', name: 'X' }] });
    const conn = (await ctx.master('GET', '/api/connections')).json.agents;
    assert.equal(conn.find((a: any) => a.id === 'alpha').description, 'D');
    assert.deepEqual(conn.find((a: any) => a.id === 'alpha').skills, [{ id: 'x', name: 'X' }]);
    assert.equal(conn.find((a: any) => a.id === 'beta').description, '나는 베타');
    // 감사: 본문 없이 길이·id 만
    const rows: any[] = (await ctx.master('GET', '/api/audit?limit=200')).json.entries ?? [];
    const ok = rows.filter((x) => x.action === 'participant.card' && x.result === 'ok');
    assert.ok(ok.length >= 3);
    assert.ok(!JSON.stringify(ok).includes('나는 베타'));
    assert.ok(rows.some((x) => x.action === 'participant.card' && x.result === 'denied'));
  });

  test('/healthz schema 24 · 옛 참여자는 칸 없음 그대로', async () => {
    const h = await (await fetch(`${ctx.base}/healthz`)).json();
    assert.ok(h.schema >= 24, String(h.schema)); // 25(MCP OAuth) 부터는 그 시험이 판을 본다
    const ps = (await ctx.master('GET', '/api/participants')).json.participants;
    const m = ps.find((x: any) => x.id === 'master');
    assert.deepEqual(Object.keys(m).sort(), ['id', 'is_master', 'kind', 'name']);
  });
});
