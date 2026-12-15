// brainStorm 한 턴 → A2A 상대에게 메시지 하나(SendStreamingMessage 또는 SendMessage+GetTask 폴링).
//
// 기억: 스레드·세대마다 A2A 맥락(contextId) 하나. 첫 턴은 contextId 없이 보내고(명세 3.4.1: 클라이언트는 제가 지은 contextId 를
//   보내지 않는 것이 기본) 상대가 지은 값을 장부(stateFile · 세션 키 해시 → {contextId, taskId})에 적어 다음 턴에 싣는다.
//   clientContext 를 켜면 스레드 id(2세대부터 `:g<세대>`)를 contextId 로 처음부터 보낸다(상대가 받아 줄 때만).
//   상대가 INPUT_REQUIRED·AUTH_REQUIRED 로 멈추면 taskId 도 적어 두고, 같은 스레드의 다음 글을 같은 taskId 로 보낸다(명세 3.4.3).
//   세대를 바꾸면(세션 교체) 키가 달라 새 맥락이다 — brainStorm 의 «새 세대는 옛 원문을 안 받는다»와 같다.
// 결과: 상태 COMPLETED → 답 글(최종 상태 메시지 + Artifact 글자 · 파일 Part 는 첨부) · INPUT_REQUIRED/AUTH_REQUIRED → 답 글에 «입력 필요» 머리 ·
//   REJECTED → 답 글 끝줄 `보류: 사유`(요청에 대한 답이면 서버가 보류로 받는다) · FAILED·CANCELED(우리가 안 시킨) → 실패(throw).
// 취소: signal 이 끊기면(brainStorm 취소·시간 초과·소유 잃음·어댑터 멈춤) CancelTask 를 보내고, 그 응답이 이미 COMPLETED 면 답을 돌려준다
//   (작업자가 «완료 우선»으로 올린다). 아니면 aborted — 작업자가 중단 확인을 보낸다.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { RunTurn, TurnRequest, TurnResult } from '../openclaw-channel/src/worker.js';
import { parseSessionKey } from '../openclaw-channel/src/mapping.js';
import { t } from '../../src/i18n.js';
import { A2AClient, type SendRequest } from './client.js';
import { readCapped, type Fetch } from './net.js';
import {
  A2AError,
  ERR,
  INTERRUPTED,
  shortState,
  TERMINAL,
  type A2AMessage,
  type AgentCard,
  type Artifact,
  type Part,
  type StreamResponse,
  type Task,
} from './protocol.js';

export interface A2ARunnerOptions {
  client: A2AClient;
  card: AgentCard;
  /** 카드가 streaming 을 밝히고 끄지 않았으면 SSE */
  stream: boolean;
  /** 비스트리밍 GetTask 폴링 주기 */
  pollMs: number;
  /** 한 턴 상한 — 넘으면 CancelTask 후 실패 */
  timeoutMs: number;
  /** 보내는 글: 'prompt' = brainStorm 턴 글(아직 못 본 글 전부 · 작성자 표시) · 'trigger' = 원인 글 본문만 */
  text: 'prompt' | 'trigger';
  /** contextId 를 스레드 id 로 처음부터 보낸다(기본 끔 — 명세 권고) */
  clientContext: boolean;
  /** 보내는 쪽 첨부를 파일 Part(raw)로 싣는 상한(바이트 합 · 0 = 싣지 않음, 이름만 글에) */
  attachMaxBytes: number;
  /** 받는 쪽 파일 Part 한 개 상한(바이트) — 넘으면 첨부 대신 글에 이름만 */
  fileMaxBytes: number;
  /** url 파일 Part 를 내려받나 — 'same-origin'(카드 출처 + A2A_ALLOW_HOSTS 만 · 기본) · 'never'(글에 링크만) */
  fetchUrlParts: 'same-origin' | 'never';
  /** url 파일 Part 를 받아도 되는 주소인가(v0.57.0 · net.ts 의 출처·허용 목록 검사) — 막으면 사유. 없으면 접속 주소와 같은 출처만 */
  urlAllowed?: (url: string) => string | null;
  /** 스트림이 끝 없이 끊겼을 때 SubscribeToTask 로 다시 붙는 횟수 상한(카드 streaming 일 때만 · 0 = 바로 GetTask) */
  resubscribeMax?: number;
  /** 인증 머리(url Part 를 같은 출처에서 받을 때도 싣는다) */
  authHeaders?: Record<string, string>;
  /** 카드 출처 — 인증 머리를 실어도 되는 출처(접속 주소와 함께) */
  cardOrigin?: string;
  stateFile?: string;
  /** 오류 문자열에서 비밀을 가린다 */
  redact: (s: string) => string;
  fetchImpl?: Fetch;
  log?: { info(m: string): void; warn(m: string): void };
}

interface BookEntry {
  contextId?: string;
  /** 멈춘(입력 필요) 작업 — 다음 글을 여기로 잇는다 */
  taskId?: string;
  state?: string;
  at: number;
}

const BOOK_MAX = 500;

export function bookKey(sessionKey: string): string {
  return createHash('sha256').update('brainstorm-a2a:' + sessionKey).digest('hex').slice(0, 32);
}

function loadBook(file?: string): Record<string, BookEntry> {
  if (!file) return {};
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}

/** 파트 묶음 → 글자 · 파일 · 데이터 */
export function splitParts(parts: Part[] | undefined): { texts: string[]; files: Part[]; data: unknown[] } {
  const out = { texts: [] as string[], files: [] as Part[], data: [] as unknown[] };
  for (const p of parts ?? []) {
    if (!p || typeof p !== 'object') continue;
    if (typeof p.text === 'string') out.texts.push(p.text);
    else if (typeof p.raw === 'string' || typeof p.url === 'string') out.files.push(p);
    else if ('data' in p) out.data.push(p.data);
  }
  return out;
}

/**
 * 스트림·폴링이 모으는 작업 모습 — 마지막 상태 + Artifact(조각 이어 붙이기).
 * v0.57.0(비전 #2492): 사건이 두 번 와도(다시 붙기 · 스트림과 GetTask 겹침) 한 번만 친다 —
 *   · 작업 id 가 정해진 뒤 다른 작업의 사건은 버린다(한 contextId 에 작업 둘이 섞이지 않게)
 *   · 끝 상태(COMPLETED·FAILED·CANCELED·REJECTED)에 닿은 뒤의 상태·조각은 버린다(되돌아가지 않음)
 *   · 이어 붙이는 조각(append)은 «artifactId + 내용 해시»로 한 번만 — 같은 조각이 다시 오면 버린다
 */
export class TaskView {
  taskId: string | null = null;
  contextId: string | null = null;
  state: string | null = null;
  statusMessage: A2AMessage | null = null;
  /** 작업 없이 메시지만 온 답(명세: SendMessage 가 Message 를 돌려줄 수 있다) */
  directMessage: A2AMessage | null = null;
  artifacts = new Map<string, Artifact>();
  /** 버린 사건 수(다른 작업 · 끝 뒤 · 겹친 조각) — 실행 기록에 남긴다 */
  dropped = { otherTask: 0, afterTerminal: 0, dupChunk: 0 };
  private chunks = new Map<string, Set<string>>();

  private mine(taskId: string | undefined): boolean {
    if (!taskId || !this.taskId || taskId === this.taskId) return true;
    this.dropped.otherTask++;
    return false;
  }
  private get final(): boolean {
    return !!this.state && TERMINAL.has(this.state);
  }

  applyTask(task: Task) {
    if (!task || !this.mine(task.id)) return;
    if (this.final) {
      this.dropped.afterTerminal++;
      return;
    }
    this.taskId = task.id ?? this.taskId;
    this.contextId = task.contextId ?? this.contextId;
    // 상태는 통째로 바뀐다(TaskStatus 하나) — 새 상태에 메시지가 없으면 앞 메시지(WORKING 의 경과 등)를 버린다
    if (task.status?.state) {
      this.state = String(task.status.state);
      this.statusMessage = task.status.message ?? null;
    }
    // 작업 모습(스냅숏)의 Artifact 는 그 시점 전체다 — 바꿔 끼운다(본 조각 기록은 남겨 다시 온 조각을 버린다)
    for (const a of task.artifacts ?? []) if (a?.artifactId) this.artifacts.set(a.artifactId, { ...a, parts: [...(a.parts ?? [])] });
  }

  apply(ev: StreamResponse) {
    if (ev.task) this.applyTask(ev.task);
    else if (ev.message) {
      if (!this.mine(ev.message.taskId)) return;
      if (this.final) {
        this.dropped.afterTerminal++;
        return;
      }
      this.directMessage = ev.message;
      this.contextId = ev.message.contextId ?? this.contextId;
    } else if (ev.statusUpdate) {
      const u = ev.statusUpdate;
      if (!this.mine(u.taskId)) return;
      if (this.final) {
        if (u.status?.state !== this.state) this.dropped.afterTerminal++;
        return;
      }
      this.taskId = u.taskId ?? this.taskId;
      this.contextId = u.contextId ?? this.contextId;
      if (u.status?.state) {
        this.state = String(u.status.state);
        this.statusMessage = u.status.message ?? null;
      }
    } else if (ev.artifactUpdate) {
      const u = ev.artifactUpdate;
      if (!this.mine(u.taskId)) return;
      if (this.final) {
        this.dropped.afterTerminal++;
        return;
      }
      this.taskId = u.taskId ?? this.taskId;
      this.contextId = u.contextId ?? this.contextId;
      const a = u.artifact;
      if (!a?.artifactId) return;
      const h = createHash('sha256')
        .update(JSON.stringify([!!u.append, !!u.lastChunk, a.parts ?? [], a.name ?? null]))
        .digest('base64url');
      let seen = this.chunks.get(a.artifactId);
      if (!seen) this.chunks.set(a.artifactId, (seen = new Set()));
      if (seen.has(h)) {
        this.dropped.dupChunk++;
        return;
      }
      seen.add(h);
      const prev = this.artifacts.get(a.artifactId);
      if (u.append && prev) {
        // 이어지는 조각(append): 앞 Part 가 글자이고 새 첫 Part 도 글자면 사이 없이 잇는다
        const add = [...(a.parts ?? [])];
        const last = prev.parts[prev.parts.length - 1];
        if (last && typeof last.text === 'string' && add.length && typeof add[0].text === 'string') {
          prev.parts[prev.parts.length - 1] = { ...last, text: last.text + add[0].text };
          add.shift();
        }
        prev.parts.push(...add);
      } else this.artifacts.set(a.artifactId, { ...a, parts: [...(a.parts ?? [])] });
    }
  }

  get done(): boolean {
    return !!this.directMessage || (!!this.state && (TERMINAL.has(this.state) || INTERRUPTED.has(this.state)));
  }
}

/** 글자 Part 를 이어 붙인다 — 이어진 조각(append)은 사이 없이, 서로 다른 Part 는 줄 하나로 */
function joinTexts(parts: Part[] | undefined): string {
  return splitParts(parts).texts.join('\n').trim();
}

const SAFE_NAME = (s: string) => s.replace(/[\u0000-\u001f/\\]+/g, '_').slice(0, 180) || 'file';

export function makeA2ARunner(o: A2ARunnerOptions): RunTurn & { book: Record<string, BookEntry> } {
  const book = loadBook(o.stateFile);
  const save = () => {
    const keys = Object.keys(book).sort((a, b) => (book[a].at ?? 0) - (book[b].at ?? 0));
    for (const k of keys.slice(0, Math.max(0, keys.length - BOOK_MAX))) delete book[k];
    if (!o.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(o.stateFile), { recursive: true, mode: 0o700 });
      const tmp = `${o.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(book), { mode: 0o600 });
      fs.renameSync(tmp, o.stateFile);
    } catch {}
  };
  const endpointOrigin = (() => {
    try {
      return new URL(o.client.url).origin;
    } catch {
      return null;
    }
  })();

  /** 보내는 쪽 첨부 → 파일 Part(raw base64). 상한을 넘는 것은 글에 이름만(프롬프트에 이미 목록이 있다) */
  async function outboundFiles(req: TurnRequest, signal: AbortSignal): Promise<Part[]> {
    if (!o.attachMaxBytes || !req.attachments?.length || !req.fetchAttachment) return [];
    const out: Part[] = [];
    let total = 0;
    for (const a of req.attachments) {
      if (total + a.size > o.attachMaxBytes) continue;
      try {
        const data = await req.fetchAttachment(a.id, signal);
        total += data.length;
        out.push({ raw: data.toString('base64'), filename: a.name, mediaType: a.mime || 'application/octet-stream' });
      } catch (e) {
        o.log?.warn(`a2a: 첨부 받기 실패 ${a.id} ${o.redact((e as Error).message)}`);
      }
    }
    return out;
  }

  /** 받은 파일 Part → 첨부 바이트. url 은 같은 출처만 받는다(기본) — 아니면 글에 링크 */
  async function inboundFile(p: Part, i: number, signal: AbortSignal): Promise<{ file?: { name: string; data: Buffer }; note?: string }> {
    const name = SAFE_NAME(p.filename || `a2a-file-${i + 1}`);
    if (typeof p.raw === 'string') {
      const data = Buffer.from(p.raw, 'base64');
      if (!data.length) return { note: name };
      if (data.length > o.fileMaxBytes) return { note: `${name} (${data.length} B — too large)` };
      return { file: { name, data } };
    }
    const url = String(p.url ?? '');
    let why: string | null = 'not_allowed';
    try {
      const u = new URL(url);
      if (!/^https?:$/.test(u.protocol)) why = 'scheme';
      else if (o.urlAllowed) why = o.urlAllowed(url);
      else why = endpointOrigin && u.origin === endpointOrigin ? null : 'not_same_origin';
    } catch {}
    if (o.fetchUrlParts !== 'same-origin' || why) return { note: `${name} — ${url}` };
    try {
      const f = o.fetchImpl ?? fetch;
      // 인증 머리는 카드 출처(또는 접속 주소)와 같은 출처일 때만 싣는다 — 허용 목록의 다른 호스트에 자격 증명을 흘리지 않는다
      const sameOrigin = new URL(url).origin === endpointOrigin || new URL(url).origin === o.cardOrigin;
      const res = await f(url, { method: 'GET', headers: sameOrigin ? { ...(o.authHeaders ?? {}) } : {}, signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return { note: `${name} — ${url} (HTTP ${res.status})` };
      }
      const data = await readCapped(res, o.fileMaxBytes, name).catch(() => null);
      if (!data) return { note: `${name} — ${url} (too large)` };
      return { file: { name, data } };
    } catch (e) {
      return { note: `${name} — ${url} (${o.redact((e as Error).message).slice(0, 120)})` };
    }
  }

  /** 다 모인 작업 모습 → TurnResult(답 글 · 파일). FAILED·CANCELED 는 던진다 */
  async function render(v: TaskView, lang: string | undefined, signal: AbortSignal, extra: Record<string, unknown>): Promise<TurnResult> {
    const st = v.directMessage ? 'TASK_STATE_COMPLETED' : v.state ?? 'TASK_STATE_UNSPECIFIED';
    const msgParts = v.directMessage?.parts ?? v.statusMessage?.parts;
    const statusText = joinTexts(msgParts);
    if (st === 'TASK_STATE_FAILED') throw new Error(`A2A task FAILED${v.taskId ? ` task=${v.taskId}` : ''}${statusText ? `: ${statusText.slice(0, 400)}` : ''}`);
    if (st === 'TASK_STATE_CANCELED') throw new Error(`A2A task CANCELED by agent${v.taskId ? ` task=${v.taskId}` : ''}${statusText ? `: ${statusText.slice(0, 400)}` : ''}`);
    const blocks: string[] = [];
    const files: { name: string; data: Buffer }[] = [];
    const notes: string[] = [];
    let fileIdx = 0;
    const fileKeys = new Set<string>();
    const take = async (parts: Part[] | undefined) => {
      const sp = splitParts(parts);
      for (const d of sp.data) blocks.push('```json\n' + JSON.stringify(d, null, 2).slice(0, 20_000) + '\n```');
      for (const p of sp.files) {
        const r = await inboundFile(p, fileIdx++, signal);
        if (r.file) {
          // 같은 이름·같은 바이트는 한 번만(상태 메시지와 Artifact 에 같은 파일이 겹쳐 와도 첨부 하나)
          const k = `${r.file.name}\0${createHash('sha256').update(r.file.data).digest('hex')}`;
          if (!fileKeys.has(k)) (fileKeys.add(k), files.push(r.file));
        }
        if (r.note && !notes.includes(r.note)) notes.push(r.note);
      }
    };
    if (statusText) blocks.push(statusText);
    await take(msgParts);
    for (const a of v.artifacts.values()) {
      const tx = joinTexts(a.parts);
      if (tx) blocks.push(v.artifacts.size > 1 && a.name ? `**${a.name}**\n${tx}` : tx);
      await take(a.parts);
    }
    if (files.length) blocks.push(t(lang, 'prompt.a2a.files', { names: files.map((f) => f.name).join(', ') }));
    if (notes.length) blocks.push(t(lang, 'prompt.a2a.files_not_attached', { list: notes.join(' · ') }));
    let body = blocks.join('\n\n').trim();
    if (INTERRUPTED.has(st)) {
      const head = st === 'TASK_STATE_AUTH_REQUIRED' ? t(lang, 'prompt.a2a.auth_required') : t(lang, 'prompt.a2a.input_required');
      body = `${head}\n\n${body || t(lang, 'prompt.a2a.no_text')}`;
    } else if (st === 'TASK_STATE_REJECTED') {
      // 끝줄 `보류: 사유` — 요청(request)에 대한 답이면 서버가 보류로 받고, 아니면 글에 그대로 보인다
      const reason = (statusText.split('\n').find((l) => l.trim()) ?? '').trim().slice(0, 200) || t(lang, 'prompt.a2a.rejected_no_reason');
      const rest = body.trim();
      body = `${rest ? `${rest}\n\n` : ''}${t(lang, 'proto.hold')}: ${reason}`;
    } else if (!body && files.length === 0) body = '';
    return {
      text: body,
      files,
      meta: { provider: 'a2a', model: o.card.version ? `${o.card.name}@${o.card.version}` : o.card.name, sessionId: v.contextId ?? undefined },
      extra: {
        ...extra,
        task_id: v.taskId,
        context_id: v.contextId,
        state: shortState(st),
        artifacts: v.artifacts.size,
        files: files.length,
        ...(v.dropped.otherTask || v.dropped.afterTerminal || v.dropped.dupChunk ? { dropped: { ...v.dropped } } : {}),
      },
    };
  }

  const run = (async (req: TurnRequest): Promise<TurnResult> => {
    const key = bookKey(req.sessionKey);
    const entry = book[key];
    const parsed = parseSessionKey(req.sessionKey);
    const started = Date.now();
    const ac = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new Error('timeout'));
    }, o.timeoutMs);
    const onOuter = () => ac.abort(req.signal.reason ?? new Error('aborted'));
    if (req.signal.aborted) onOuter();
    else req.signal.addEventListener('abort', onOuter, { once: true });
    const signal = ac.signal;

    const v = new TaskView();
    const extra: Record<string, unknown> = { binding: o.client.binding, stream: o.stream };
    try {
      let contextId = entry?.contextId;
      if (!contextId && o.clientContext && req.threadId) contextId = parsed && parsed.generation > 1 ? `${req.threadId}:g${parsed.generation}` : req.threadId;
      let taskId = entry?.taskId;
      // 답장이면: 그 글이 내 «입력 필요·인증 필요» 답이고 같은 세션(스레드·세대)이면 그 글을 낸 실행의 숨은 메타(usage.a2a)로 잇는다 —
      // 장부가 날아갔거나(다른 몸 · 지움) 더 옛 멈춤에 답할 때도 같은 작업으로 간다
      if (req.replyTo) {
        try {
          const tg = await req.replyTo.lookup(signal);
          const u = tg?.usage;
          if (u && typeof u.task_id === 'string' && (u.state === 'input_required' || u.state === 'auth_required') && u.session_key === req.sessionKey) {
            taskId = u.task_id;
            if (typeof u.context_id === 'string' && u.context_id) contextId = u.context_id;
            extra.reply_to_seq = req.replyTo.seq;
            extra.task_from_reply = true;
          }
        } catch (e) {
          if (signal.aborted) throw e;
          o.log?.warn(`a2a: 답장 대상 글을 못 읽었다 seq=${req.replyTo.seq} ${o.redact((e as Error).message)}`);
        }
      }
      const text = o.text === 'trigger' ? (req.texts?.[req.texts.length - 1] ?? req.prompt) : req.prompt;
      const files = await outboundFiles(req, signal);
      const mk = (): SendRequest => ({
        message: {
          messageId: randomUUID(),
          role: 'ROLE_USER',
          parts: [{ text, mediaType: 'text/plain' }, ...files],
          ...(contextId ? { contextId } : {}),
          ...(taskId ? { taskId } : {}),
          metadata: { 'brainstorm/run': req.runId, ...(req.sender ? { 'brainstorm/sender': req.sender.name } : {}) },
        },
        configuration: { acceptedOutputModes: ['text/plain', 'text/markdown', 'application/json', '*/*'], ...(o.stream ? {} : { returnImmediately: true }) },
      });
      extra.continued_task = !!taskId;
      req.onProgress?.(t(req.lang, 'prompt.a2a.progress_sent', { name: o.card.name }));
      const onEv = (ev: StreamResponse) => {
        const before = v.state;
        v.apply(ev);
        if (v.state && v.state !== before) req.onProgress?.(t(req.lang, 'prompt.a2a.progress_state', { state: shortState(v.state) }));
        const line = joinTexts(ev.statusUpdate?.status?.message?.parts).split('\n')[0];
        if (line && ev.statusUpdate && !TERMINAL.has(String(ev.statusUpdate.status.state)) && !INTERRUPTED.has(String(ev.statusUpdate.status.state)))
          req.onProgress?.(`«${line.slice(0, 140)}»`);
        if (v.taskId && !extra.task_id_first) extra.task_id_first = v.taskId;
      };
      let ended: 'closed' | 'disconnected' = 'closed';
      const send = async () => {
        if (o.stream) {
          ended = await o.client.streamMessage(mk(), signal, onEv);
        } else {
          onEv(await o.client.sendMessage(mk(), signal));
        }
      };
      try {
        await send();
      } catch (e) {
        // 멈춘 작업을 잇는데 상대가 «없음·이미 끝남»이면 taskId 없이 한 번 더(같은 맥락에 새 작업)
        if (taskId && e instanceof A2AError && (e.code === ERR.TASK_NOT_FOUND || e.code === ERR.UNSUPPORTED_OPERATION) && !signal.aborted) {
          o.log?.warn(`a2a: 이어 보낼 작업이 없다(${e.code}) — 새 작업으로`);
          taskId = undefined;
          extra.continued_task = false;
          await send();
        } else throw e;
      }
      // 스트림이 끝 표시 없이 닫혔거나 끊겼으면: SubscribeToTask 로 다시 붙는다(카드 streaming · 상한 resubscribeMax) → 안 되면 GetTask 폴링.
      // 폴링 모드는 처음부터 GetTask
      const sleep = (ms: number) =>
        new Promise<void>((r, j) => {
          const tm = setTimeout(r, ms);
          signal.addEventListener('abort', () => (clearTimeout(tm), j(signal.reason)), { once: true });
        });
      let resubs = 0;
      let subscribeOff = false;
      while (!v.done) {
        if (!v.taskId) throw new A2AError('응답에 task·message 가 없다', null);
        if (o.stream && !subscribeOff && resubs < (o.resubscribeMax ?? 3)) {
          resubs++;
          extra.resubscribed = resubs;
          if (ended === 'disconnected') extra.disconnected = true;
          await sleep(Math.min(2_000, 100 * 2 ** (resubs - 1)));
          try {
            ended = await o.client.subscribe(v.taskId, signal, onEv);
          } catch (e) {
            if (signal.aborted) throw e;
            const code = e instanceof A2AError ? e.code : null;
            const http = e instanceof A2AError ? e.httpStatus : null;
            // 명세: 끝난 작업 · 스트리밍 안 함 = UNSUPPORTED_OPERATION. 그 밖(없음·404·405·인증)도 더 붙지 않고 GetTask 로
            if (code === ERR.UNSUPPORTED_OPERATION || code === ERR.TASK_NOT_FOUND || code === -32601 || (http !== null && http >= 400)) subscribeOff = true;
            o.log?.warn(`a2a: 다시 붙기 실패(${resubs}) task=${v.taskId} ${o.redact((e as Error).message).slice(0, 200)}`);
          }
          continue;
        }
        if (o.stream) extra.poll_after_stream = true;
        await sleep(o.pollMs);
        v.applyTask(await o.client.getTask(v.taskId, signal));
        if (v.state) req.onProgress?.(t(req.lang, 'prompt.a2a.progress_state', { state: shortState(v.state) }));
      }
      // 장부: 맥락은 남기고, 멈춘 작업이면 taskId 도
      const st = v.directMessage ? 'TASK_STATE_COMPLETED' : v.state!;
      book[key] = { contextId: v.contextId ?? contextId, taskId: INTERRUPTED.has(st) && v.taskId ? v.taskId : undefined, state: st, at: Date.now() };
      save();
      const r = await render(v, req.lang, signal, extra);
      r.durationMs = Date.now() - started;
      return r;
    } catch (e) {
      if (signal.aborted) {
        // 끊김(취소·시간 초과·소유 잃음·멈춤) → 상대 작업도 멈춘다. 이미 끝났으면 그 답(완료 우선)
        const why = timedOut ? 'timeout' : String((signal.reason as Error)?.message ?? 'aborted');
        extra.cancel_reason = why;
        if (v.taskId && !(v.state && TERMINAL.has(v.state))) {
          try {
            const tk = await o.client.cancelTask(v.taskId, AbortSignal.timeout(10_000));
            v.applyTask(tk);
            extra.cancel = shortState(tk.status?.state);
          } catch (ce) {
            extra.cancel = ce instanceof A2AError && ce.code === ERR.TASK_NOT_CANCELABLE ? 'not_cancelable' : 'error';
            // 못 멈춘다면 지금 모습을 한 번 본다 — 이미 끝났을 수 있다
            try {
              v.applyTask(await o.client.getTask(v.taskId, AbortSignal.timeout(10_000)));
            } catch {}
          }
        }
        if (v.contextId) {
          book[key] = { contextId: v.contextId, state: v.state ?? undefined, at: Date.now() };
          save();
        }
        if (!timedOut && v.state === 'TASK_STATE_COMPLETED') {
          o.log?.info(`a2a: 취소 전에 작업이 끝나 있었다 task=${v.taskId} — 답을 올린다(완료 우선)`);
          const r = await render(v, req.lang, AbortSignal.timeout(60_000), extra);
          r.durationMs = Date.now() - started;
          return r;
        }
        if (timedOut) throw new Error(`timeout ${o.timeoutMs}ms${v.taskId ? ` task=${v.taskId}` : ''} (cancel: ${extra.cancel ?? '-'})`);
        return { text: '', aborted: true, extra };
      }
      const msg = o.redact((e as Error).message ?? String(e));
      throw new Error(`${msg}${v.taskId && !msg.includes('task=') ? ` task=${v.taskId}` : ''}`.slice(0, 900));
    } finally {
      clearTimeout(timer);
      req.signal.removeEventListener('abort', onOuter);
    }
  }) as RunTurn & { book: Record<string, BookEntry> };
  run.book = book;
  return run;
}
