// A2A 클라이언트 — 카드 받기 · SendMessage / SendStreamingMessage / SubscribeToTask / GetTask / CancelTask.
// 바인딩 둘: JSON-RPC 2.0(명세 9절 · 메서드 이름 PascalCase) · HTTP+JSON(명세 11절 · POST /message:send 등).
// 모든 요청에 `A2A-Version: 1.0`(명세 3.6.1). 인증 머리는 설정이 준 이름·값 하나 — 값은 로그·오류에 싣지 않는다(부르는 쪽이 가린다).
// v0.57.0: 응답·SSE 사건 크기 상한 · 401/403 이 이어지면 물러섬(AuthGate) · 스트림이 끝 없이 끊기면 'disconnected' 로 돌려준다(부르는 쪽이 다시 붙음).
import { randomUUID } from 'node:crypto';
import { httpFetch } from '../openai/http.js';
import { readCapped, type Fetch } from './net.js';
import {
  A2A_VERSION,
  A2AError,
  checkCard,
  REASON_CODE,
  type AgentCard,
  type A2AMessage,
  type Binding,
  type StreamResponse,
  type Task,
} from './protocol.js';

export interface SendRequest {
  message: A2AMessage;
  configuration?: { acceptedOutputModes?: string[]; historyLength?: number; returnImmediately?: boolean };
  metadata?: Record<string, unknown>;
}

export interface ClientLimits {
  /** JSON 응답 하나 상한(바이트) */
  responseMaxBytes: number;
  /** SSE 사건 하나(한 줄 · data 묶음) 상한(글자) */
  sseMaxBytes: number;
}

export const DEFAULT_LIMITS: ClientLimits = { responseMaxBytes: 64 * 1024 * 1024, sseMaxBytes: 64 * 1024 * 1024 };

/** 카드 받기(GET · 시간 상한 15초 · 크기 상한). 인증 머리는 주면 싣는다 */
export async function fetchCard(
  url: string,
  opts: { headers?: Record<string, string>; fetchImpl?: Fetch; timeoutMs?: number; maxBytes?: number } = {},
): Promise<AgentCard> {
  const f = opts.fetchImpl ?? httpFetch;
  let res: Response;
  try {
    res = await f(url, {
      method: 'GET',
      headers: { Accept: 'application/json', 'A2A-Version': A2A_VERSION, ...(opts.headers ?? {}) },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
  } catch (e) {
    throw new A2AError(`Agent Card 를 못 받았다: ${(e as Error).message}`, null, (e as A2AError).reason ?? null);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new A2AError(`Agent Card 를 못 받았다: HTTP ${res.status}`, null, null, res.status);
  }
  let j: unknown;
  try {
    j = JSON.parse((await readCapped(res, opts.maxBytes ?? 1024 * 1024, 'Agent Card')).toString('utf8'));
  } catch (e) {
    if (e instanceof A2AError) throw new A2AError(`Agent Card 를 못 받았다: ${e.message}`, null, e.reason);
    throw new A2AError('Agent Card 가 JSON 이 아니다', null);
  }
  return checkCard(j);
}

/** SSE 사건 나누개 — 빈 줄에서 사건 하나(data 여러 줄은 \n 으로 잇는다 · 주석 `:` 줄은 버린다). 한 사건·한 줄이 상한을 넘으면 던진다 */
export class SseEvents {
  private buf = '';
  private data: string[] = [];
  private size = 0;
  constructor(private readonly max = Infinity) {}
  push(chunk: string): string[] {
    this.buf += chunk;
    const out: string[] = [];
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      if (line === '') {
        if (this.data.length) out.push(this.data.join('\n'));
        this.data = [];
        this.size = 0;
      } else if (line.startsWith('data:')) {
        this.size += line.length;
        if (this.size > this.max) throw new A2AError(`SSE 사건이 너무 크다(> ${this.max})`, null, 'TOO_LARGE');
        this.data.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (this.buf.length > this.max) throw new A2AError(`SSE 한 줄이 너무 크다(> ${this.max})`, null, 'TOO_LARGE');
    return out;
  }
  flush(): string[] {
    const out = this.push('\n\n');
    this.buf = '';
    return out;
  }
}

/**
 * 401/403 물러서기 — 상대(+자격 증명) 하나에 하나. 거절이 이어질 때마다 기다림을 두 배로(상한까지) 늘리고, 그동안 작업자는 claim 하지 않는다
 * (전달은 서버 큐에 남는다). 2xx 하나면 풀린다.
 */
export class AuthGate {
  failures = 0;
  until = 0;
  lastStatus: number | null = null;
  constructor(
    readonly baseMs = 60_000,
    readonly maxMs = 3_600_000,
    private readonly now: () => number = Date.now,
  ) {}
  fail(status: number): number {
    this.failures++;
    this.lastStatus = status;
    const wait = Math.min(this.maxMs, this.baseMs * 2 ** Math.min(this.failures - 1, 30));
    this.until = this.now() + wait;
    return wait;
  }
  ok() {
    this.failures = 0;
    this.until = 0;
    this.lastStatus = null;
  }
  get blocked(): boolean {
    return this.now() < this.until;
  }
  get waitMs(): number {
    return Math.max(0, this.until - this.now());
  }
}

export type StreamEnd = 'closed' | 'disconnected';

export class A2AClient {
  private readonly f: Fetch;
  private seq = 0;
  constructor(
    readonly binding: Binding,
    readonly url: string,
    private readonly headers: Record<string, string> = {},
    readonly tenant?: string,
    fetchImpl?: Fetch,
    readonly limits: ClientLimits = DEFAULT_LIMITS,
    readonly gate?: AuthGate,
  ) {
    this.f = fetchImpl ?? httpFetch; // 내장 fetch 의 300초 무응답 제한을 피한다(adapter/openai/http.ts)
  }

  private hdr(accept: string): Record<string, string> {
    return { 'Content-Type': 'application/json', Accept: accept, 'A2A-Version': A2A_VERSION, ...this.headers };
  }

  private httpPath(p: string): string {
    return `${this.url}${this.tenant ? `/${encodeURIComponent(this.tenant)}` : ''}${p}`;
  }

  private rpcBody(method: string, params: Record<string, unknown>): string {
    return JSON.stringify({ jsonrpc: '2.0', id: `bs-${++this.seq}-${randomUUID().slice(0, 8)}`, method, params: this.tenant ? { tenant: this.tenant, ...params } : params });
  }

  /** 보내고 인증 결과를 문지기에 적는다 — 401/403 은 본문을 버리고 바로 던진다(본문에 무엇이 비칠지 모른다) */
  private async send(url: string, init: RequestInit): Promise<Response> {
    const res = await this.f(url, init);
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      const wait = this.gate?.fail(res.status);
      throw new A2AError(`A2A 인증 거절 HTTP ${res.status}${wait ? ` — ${Math.round(wait / 1000)}초 물러섬` : ''}`, null, 'UNAUTHENTICATED', res.status);
    }
    if (res.ok) this.gate?.ok();
    return res;
  }

  /** 오류 응답 읽기 — JSON-RPC `error{code,message,data}` · HTTP+JSON `error{code,status,message,details[ErrorInfo]}` */
  private static errorOf(j: any, httpStatus: number | null): A2AError {
    const e = j?.error;
    if (e && typeof e === 'object') {
      const details = Array.isArray(e.details) ? e.details : Array.isArray(e.data) ? e.data : [];
      const reason = details.find((d: any) => typeof d?.reason === 'string')?.reason ?? null;
      const code = typeof e.code === 'number' && e.code < 0 ? e.code : reason && REASON_CODE[reason] !== undefined ? REASON_CODE[reason] : null;
      return new A2AError(`A2A 오류${code !== null ? ` ${code}` : ''}${reason ? ` ${reason}` : ''}: ${String(e.message ?? e.status ?? '').slice(0, 300)}`, code, reason, httpStatus);
    }
    // application/problem+json(명세 6.4 의 옛 꼴)도 받는다
    if (j && typeof j === 'object' && (j.title || j.detail)) return new A2AError(`A2A 오류 HTTP ${httpStatus}: ${String(j.title ?? '')} ${String(j.detail ?? '')}`.trim(), null, null, httpStatus);
    return new A2AError(`A2A 오류 HTTP ${httpStatus ?? '?'}`, null, null, httpStatus);
  }

  private async json(res: Response): Promise<any> {
    const text = (await readCapped(res, this.limits.responseMaxBytes, 'A2A 응답')).toString('utf8');
    let j: any = null;
    try {
      j = text ? JSON.parse(text) : null;
    } catch {
      throw new A2AError(`응답이 JSON 이 아니다(HTTP ${res.status})`, null, null, res.status);
    }
    if (this.binding === 'JSONRPC') {
      if (j?.error) throw A2AClient.errorOf(j, res.status);
      if (!res.ok) throw A2AClient.errorOf(j, res.status);
      if (!j || !('result' in j)) throw new A2AError('JSON-RPC 응답에 result 가 없다', null, null, res.status);
      return j.result;
    }
    if (!res.ok || j?.error) throw A2AClient.errorOf(j, res.status);
    return j;
  }

  /** SendMessage — 응답은 {task} 또는 {message}(명세 9.4.1 · 11.4) */
  async sendMessage(req: SendRequest, signal?: AbortSignal): Promise<StreamResponse> {
    const res =
      this.binding === 'JSONRPC'
        ? await this.send(this.url, { method: 'POST', headers: this.hdr('application/json'), body: this.rpcBody('SendMessage', req as any), signal })
        : await this.send(this.httpPath('/message:send'), { method: 'POST', headers: this.hdr('application/json'), body: JSON.stringify(this.tenant ? { tenant: this.tenant, ...req } : req), signal });
    return (await this.json(res)) as StreamResponse;
  }

  async getTask(id: string, signal?: AbortSignal, historyLength?: number): Promise<Task> {
    if (this.binding === 'JSONRPC') {
      const params: Record<string, unknown> = { id };
      if (historyLength !== undefined) params.historyLength = historyLength;
      const res = await this.send(this.url, { method: 'POST', headers: this.hdr('application/json'), body: this.rpcBody('GetTask', params), signal });
      return (await this.json(res)) as Task;
    }
    const q = historyLength !== undefined ? `?historyLength=${historyLength}` : '';
    const res = await this.send(this.httpPath(`/tasks/${encodeURIComponent(id)}${q}`), { method: 'GET', headers: this.hdr('application/json'), signal });
    return (await this.json(res)) as Task;
  }

  async cancelTask(id: string, signal?: AbortSignal): Promise<Task> {
    const res =
      this.binding === 'JSONRPC'
        ? await this.send(this.url, { method: 'POST', headers: this.hdr('application/json'), body: this.rpcBody('CancelTask', { id }), signal })
        : await this.send(this.httpPath(`/tasks/${encodeURIComponent(id)}:cancel`), { method: 'POST', headers: this.hdr('application/json'), body: '{}', signal });
    return (await this.json(res)) as Task;
  }

  /**
   * SendStreamingMessage — SSE 사건마다 onEvent(StreamResponse). JSON-RPC 는 사건마다 `{jsonrpc,id,result}` 봉투(명세 9.4.2),
   * HTTP+JSON 은 StreamResponse 그대로(11.7). 서버가 SSE 대신 JSON 을 주면(오류 등) 그것을 읽는다.
   * 돌려주는 값: 'closed'(서버가 닫음) · 'disconnected'(읽다가 연결이 끊김 — signal 로 끊은 것은 던진다)
   */
  async streamMessage(req: SendRequest, signal: AbortSignal, onEvent: (ev: StreamResponse) => void): Promise<StreamEnd> {
    const res =
      this.binding === 'JSONRPC'
        ? await this.send(this.url, { method: 'POST', headers: this.hdr('text/event-stream'), body: this.rpcBody('SendStreamingMessage', req as any), signal })
        : await this.send(this.httpPath('/message:stream'), { method: 'POST', headers: this.hdr('text/event-stream'), body: JSON.stringify(this.tenant ? { tenant: this.tenant, ...req } : req), signal });
    return this.readStream(res, signal, onEvent);
  }

  /** SubscribeToTask(명세 3.1.6 · JSON-RPC `SubscribeToTask` · HTTP+JSON `GET /tasks/{id}:subscribe`) — 첫 사건은 Task 모습 */
  async subscribe(id: string, signal: AbortSignal, onEvent: (ev: StreamResponse) => void): Promise<StreamEnd> {
    const res =
      this.binding === 'JSONRPC'
        ? await this.send(this.url, { method: 'POST', headers: this.hdr('text/event-stream'), body: this.rpcBody('SubscribeToTask', { id }), signal })
        : await this.send(this.httpPath(`/tasks/${encodeURIComponent(id)}:subscribe`), { method: 'GET', headers: this.hdr('text/event-stream'), signal });
    return this.readStream(res, signal, onEvent);
  }

  private async readStream(res: Response, signal: AbortSignal, onEvent: (ev: StreamResponse) => void): Promise<StreamEnd> {
    const ctype = res.headers.get('content-type') ?? '';
    if (!ctype.includes('text/event-stream') || !res.body) {
      const r = await this.json(res);
      onEvent(r as StreamResponse);
      return 'closed';
    }
    const sse = new SseEvents(this.limits.sseMaxBytes);
    const dec = new TextDecoder();
    const take = (data: string) => {
      let j: any;
      try {
        j = JSON.parse(data);
      } catch {
        return; // 모르는 조각은 건너뛴다
      }
      if (j?.error) throw A2AClient.errorOf(j, res.status);
      if (this.binding === 'JSONRPC') {
        if (j && 'result' in j) onEvent(j.result as StreamResponse);
      } else onEvent(j as StreamResponse);
    };
    const reader = res.body.getReader();
    try {
      for (;;) {
        let r: ReadableStreamReadResult<Uint8Array>;
        try {
          r = await reader.read();
        } catch (e) {
          if (signal.aborted) throw e;
          return 'disconnected'; // 연결이 끊겼다(끝 표시 없이) — 부르는 쪽이 다시 붙거나 GetTask 로 본다
        }
        if (r.done) break;
        for (const d of sse.push(dec.decode(r.value, { stream: true }))) take(d);
      }
      for (const d of sse.push(dec.decode())) take(d);
      for (const d of sse.flush()) take(d);
      return 'closed';
    } finally {
      reader.cancel().catch(() => {});
    }
  }
}
