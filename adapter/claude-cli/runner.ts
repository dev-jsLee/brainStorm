// brainStorm 한 턴 → `claude -p` 한 번 (Claude Code CLI). Claude Code 에이전트를 붙인다.
//
// 기억: 스레드·세대마다 Claude Code 세션 하나. 세션 키(agent:…:bs:…:th:g세대) → 결정적 UUID.
//   그 세션 파일(<configDir>/projects/<cwd 인코딩>/<uuid>.jsonl)이 없으면 `--session-id <uuid>`, 있으면 `--resume <uuid>`.
//   프롬프트에는 «아직 못 본 메시지»(seen_seq 뒤)만 넣는다(openclaw-channel 과 같은 결). 세대를 바꾸면(세션 교체) 새 UUID 다.
// 취소: AbortSignal → 프로세스 그룹에 SIGTERM, 5초 뒤 SIGKILL.
// 시간 제한(마스터 2026-10-22 #820 뒤): 프롬프트 끝에 «턴 시각»(시작·끊기는 시각)을 붙이고, 자식 환경에 BRAINSTORM_THREAD_ID·BRAINSTORM_RUN_ID 를 넣는다(bs-job 이 읽는다).
//   timeoutMs 에 끊기면 실패로 끝내지 않고 같은 세션을 --resume 해 «마무리 턴»을 한 번 돌린다(wrapUpMs · 0 이면 끔) — 그 답이 스레드에 올라간다. 마무리도 넘기면 실패.
// 권한은 설정(extraArgs)이 정한다 — 이 파일은 정책을 박지 않는다. 위험 명령 가드(guard 옵션)는 그 앞의 PreToolUse 훅이다(docs/GUARD.md).
// 경과: `--output-format stream-json --verbose` 로 사건을 줄 단위로 받아 «도구: Bash — 설명» · 답 첫 줄 · «생각하는 중»을 onProgress 로 넘긴다.
//   마지막 `type:"result"` 줄은 json 출력과 같은 모양이라 결과 해석은 그대로다.
// 비용: total_cost_usd 는 resume 한 세션의 누계다 — 직전 누계를 장부(costFile · 없으면 메모리)에 두고 이번 실행분만 cost_usd 로 낸다.
//   누계는 cost_total_usd 로 따로 싣는다. 직전을 모르면(장부 없이 재시작한 뒤 첫 resume) cost_usd 는 null.
// 첨부: 턴 전에 attachDir/<첨부 id>/<이름> 으로 내려받고(있으면 건너뜀) 프롬프트 끝에 로컬 경로를 적는다 — Read 로 그림·PDF·문서를 본다.
import { t } from '../../src/i18n.js';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveRefs, type RefsOptions } from './refs.js';
import type { RunTurn, TurnAttachment, TurnRequest, TurnResult } from '../openclaw-channel/src/worker.js';

export interface ClaudeRunnerOptions {
  /** claude 실행 파일 */
  bin: string;
  /** 작업 디렉터리 — 여기의 CLAUDE.md 가 읽힌다 */
  cwd: string;
  /** Claude Code 설정 디렉터리(기본 ~/.claude) — 세션 파일이 있나로 resume 을 가른다 */
  configDir: string;
  /** 시스템 프롬프트에 덧붙일 말(brainStorm 맥락) — 함수면 턴의 언어(claim.lang)로 고른다(마스터 #823) */
  appendSystemPrompt: string | ((lang?: string) => string);
  /** 권한 등 그 밖의 인자(예: --permission-mode bypassPermissions) */
  extraArgs: string[];
  model?: string;
  /** 한 턴 최대 시간 — 넘으면 끊고 마무리 턴(wrapUpMs)으로, 그것도 없으면 실패로 돌려준다 */
  timeoutMs: number;
  /** 시간 초과 뒤 같은 세션으로 도는 마무리 턴의 최대 시간(없거나 0 이면 마무리 없이 실패) */
  wrapUpMs?: number;
  env?: NodeJS.ProcessEnv;
  /** 첨부를 내려받는 디렉터리(없으면 첨부는 목록만) */
  attachDir?: string;
  /** 세션별 비용 누계 장부(JSON). 없으면 메모리 — 재시작하면 잊는다 */
  costFile?: string;
  /** 명시적 참조 — 글의 태그 → 원자 노트(refs.ts). 없으면 끈다 */
  refs?: RefsOptions;
  /** brainStorm MCP(서버 POST /mcp · 마스터 #1865)를 턴마다 붙인다 — 실행마다 0600 설정 파일(토큰 · X-Brainstorm-Run)을 dir 에 쓰고 끝나면 지운다. 없으면 안 붙인다 */
  mcp?: { url: string; token: string; dir: string };
  /** 위험 명령 가드(guard.ts · docs/GUARD.md) — 실행마다 PreToolUse 훅 하나만 든 0600 설정 파일을 dir 에 쓰고 `--settings` 로 넘긴 뒤 지운다. 없으면 끈다 */
  guard?: GuardOptions;
}

export interface GuardOptions {
  /** guard.js 경로(빌드된 dist) */
  script: string;
  /** node 실행 파일(기본 지금 도는 node) */
  node?: string;
  /** 실행마다 설정 파일을 쓰는 곳(700) */
  dir: string;
  /** 더하기 설정 파일(extra_deny·extra_ask·allow_push) */
  config?: string;
  /** 감사 JSONL */
  audit?: string;
  /** 통과도 감사에 적는다 */
  auditAll?: boolean;
  /** 가드 한 번의 최대 초(기본 20 · 넘으면 막는다) */
  timeoutSec?: number;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** 훅 명령 — 가드가 죽거나(비정상 종료) 늦으면 exit 2 로 막는다(Claude Code 는 실패한 훅을 통과시킨다 · docs/GUARD.md «실측») */
export function guardHookCommand(g: GuardOptions): string {
  const t = g.timeoutSec ?? 20;
  const parts = ['timeout', String(t), shq(g.node ?? process.execPath), shq(g.script)];
  if (g.config) parts.push('--config', shq(g.config));
  if (g.audit) parts.push('--audit', shq(g.audit));
  if (g.auditAll) parts.push('--audit-allow');
  return `${parts.join(' ')} || { echo 'brainStorm 가드가 판정하지 못했다(비정상 종료·시간 초과) — 이 명령은 마스터 승인 대상으로 본다. 질문함 ask_question 으로 올리고 턴을 끝내라.' >&2; exit 2; }`;
}

/** 실행 하나의 가드 설정 파일(--settings) — 경로를 돌려준다 */
export function writeGuardSettings(g: GuardOptions, runId: string): string {
  fs.mkdirSync(g.dir, { recursive: true, mode: 0o700 });
  const f = path.join(g.dir, `guard-${runId.replace(/[^\w-]/g, '_')}.json`);
  const hook = { type: 'command', command: guardHookCommand(g), timeout: (g.timeoutSec ?? 20) + 10, onFailure: 'block' };
  fs.writeFileSync(f, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [hook] }] } }), { mode: 0o600 });
  return f;
}

/** 실행 하나의 MCP 설정 파일(서버 이름 brainstorm · 도구는 mcp__brainstorm__*) — 경로를 돌려준다 */
export function writeMcpConfig(m: { url: string; token: string; dir: string }, runId: string): string {
  fs.mkdirSync(m.dir, { recursive: true, mode: 0o700 });
  const f = path.join(m.dir, `mcp-${runId.replace(/[^\w-]/g, '_')}.json`);
  const conf = { mcpServers: { brainstorm: { type: 'http', url: `${m.url.replace(/\/+$/, '')}/mcp`, headers: { Authorization: `Bearer ${m.token}`, 'X-Brainstorm-Run': runId } } } };
  fs.writeFileSync(f, JSON.stringify(conf), { mode: 0o600 });
  return f;
}

/** 세션 키 → UUID(v4 모양, 결정적). 같은 키는 늘 같은 UUID */
export function sessionUuid(key: string): string {
  const h = createHash('sha256').update('brainstorm-claude:' + key).digest('hex');
  const v = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${v}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function buildArgs(o: Pick<ClaudeRunnerOptions, 'extraArgs' | 'model'> & { appendSystemPrompt: string; mcpConfig?: string; settings?: string }, uuid: string, resume: boolean): string[] {
  const a = ['-p', '--output-format', 'stream-json', '--verbose', resume ? '--resume' : '--session-id', uuid];
  if (o.appendSystemPrompt.trim()) a.push('--append-system-prompt', o.appendSystemPrompt);
  if (o.model) a.push('--model', o.model);
  // 질문함 도구는 권한 방식과 상관없이 쓸 수 있게 허용 목록에 넣는다(서버 쪽 권한·감사는 토큰이 정한다)
  if (o.mcpConfig) a.push('--mcp-config', o.mcpConfig, '--allowedTools', 'mcp__brainstorm');
  // 가드 훅 — 사용자 설정의 훅과 합쳐진다(덮지 않는다)
  if (o.settings) a.push('--settings', o.settings);
  return [...a, ...o.extraArgs];
}

/** 출력의 결과 줄(stream-json 의 마지막 `type:"result"` · json 출력이면 그 한 줄) → TurnResult. 모양이 다르면 던진다 */
export function parseResult(stdout: string): TurnResult {
  let j: any;
  const lines = stdout.trim().split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0 && !j; i--) {
    try {
      const x = JSON.parse(lines[i]);
      if (x?.type === 'result' || i === lines.length - 1) j = x;
    } catch {}
  }
  if (!j) throw new Error(`claude 출력이 JSON 이 아니다: ${stdout.slice(0, 200)}`);
  if (j?.is_error || j?.subtype !== 'success') throw new Error(`claude ${j?.subtype ?? 'error'}: ${String(j?.result ?? j?.api_error_status ?? '').slice(0, 300)}`);
  const cost = typeof j.total_cost_usd === 'number' ? round4(j.total_cost_usd) : null;
  const models = j.modelUsage && typeof j.modelUsage === 'object' ? Object.keys(j.modelUsage) : [];
  return {
    text: typeof j.result === 'string' ? j.result : '',
    meta: { provider: 'anthropic', model: models[0], agentHarnessId: 'claude-code', sessionId: j.session_id },
    durationMs: typeof j.duration_ms === 'number' ? j.duration_ms : undefined,
    usage: j.usage ? { input: j.usage.input_tokens, output: j.usage.output_tokens, cache_read: j.usage.cache_read_input_tokens, cache_write: j.usage.cache_creation_input_tokens } : null,
    extra: { num_turns: j.num_turns ?? null, cost_usd: cost, cost_total_usd: cost, models },
  };
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;
const COST_BOOK_MAX = 500;

/** 이번 실행분 비용 = 누계 − 직전 누계(새 세션이면 0부터). 장부를 고친다. 직전을 모르거나 누계가 줄면 null */
export function costDelta(book: Record<string, number>, uuid: string, resume: boolean, total: number | null): number | null {
  if (total === null) return null;
  const prev = resume ? book[uuid] : 0;
  delete book[uuid]; // 넣은 순서 = 최근 순서
  book[uuid] = total;
  for (const k of Object.keys(book).slice(0, Math.max(0, Object.keys(book).length - COST_BOOK_MAX))) delete book[k];
  return prev === undefined || total < prev ? null : round4(total - prev);
}

function loadBook(file?: string): Record<string, number> {
  if (!file) return {};
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}

/** Claude Code 가 세션을 남기는 파일 — 작업 디렉터리의 영숫자 아닌 글자를 '-' 로 바꾼 폴더 아래 */
export function sessionFile(configDir: string, cwd: string, uuid: string): string {
  return path.join(configDir, 'projects', path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-'), `${uuid}.jsonl`);
}

/** stream-json 사건 한 줄 → 화면에 보일 경과 한 줄(없으면 null) */
export function progressOf(ev: any, lang?: string): string | null {
  if (ev?.type !== 'assistant' || !Array.isArray(ev.message?.content)) return null;
  let note: string | null = null;
  for (const c of ev.message.content) {
    if (c?.type === 'tool_use') {
      const i = c.input ?? {};
      const what = i.description ?? i.command ?? i.file_path ?? i.pattern ?? i.url ?? i.prompt ?? '';
      note = what ? t(lang, 'progress.tool_what', { name: c.name, what: String(what).replace(/\s+/g, ' ').slice(0, 120) }) : t(lang, 'progress.tool', { name: c.name });
    } else if (c?.type === 'text' && typeof c.text === 'string' && c.text.trim()) {
      note = `«${c.text.trim().split('\n')[0].slice(0, 140)}»`;
    } else if (c?.type === 'thinking' && !note) note = t(lang, 'progress.thinking');
  }
  return note;
}

/** 첨부 사본 자리 — 이름은 서버가 이미 걸렀지만 여기서도 경로 밖으로 못 나가게 한 번 더 */
export function attachmentPath(dir: string, a: Pick<TurnAttachment, 'id' | 'name'>): string {
  const id = a.id.replace(/[^A-Za-z0-9_-]/g, '_');
  let name = path.basename(a.name).replace(/[\/\0]/g, '_');
  if (!name || /^\.+$/.test(name)) name = 'file';
  return path.join(dir, id, name);
}

/** 첨부를 내려받고 프롬프트에 붙일 안내 블록을 돌려준다. 하나가 실패해도 턴은 돈다(그 줄에 실패를 적는다) */
export async function stageAttachments(req: Pick<TurnRequest, 'attachments' | 'fetchAttachment' | 'signal' | 'lang'>, dir: string): Promise<string> {
  const list = req.attachments ?? [];
  if (!list.length || !req.fetchAttachment) return '';
  const lines: string[] = [];
  for (const a of list) {
    const p = attachmentPath(dir, a);
    try {
      if (!(fs.existsSync(p) && fs.statSync(p).size === a.size)) {
        const data = await req.fetchAttachment(a.id, req.signal);
        fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
        fs.writeFileSync(p, data, { mode: 0o600 });
      }
      lines.push(`#${a.seq} ${a.name} → ${p}`);
    } catch (e) {
      lines.push(t(req.lang, 'prompt.attach_download_failed', { seq: a.seq, name: a.name, err: (e as Error).message.slice(0, 120) }));
    }
  }
  return `\n\n${t(req.lang, 'prompt.attach_files_head')}\n${lines.join('\n')}`;
}

/** 마무리 턴 프롬프트 — 시간 초과로 끊긴 같은 세션에 넣는다(사전 prompt.wrap_up) */
export function wrapUpPrompt(timeoutMs: number, wrapUpMs: number, lang?: string): string {
  return t(lang, 'prompt.wrap_up', { limit: Math.round(timeoutMs / 60000), wrap: Math.max(1, Math.round(wrapUpMs / 60000)) });
}

/** 프롬프트 끝에 붙는 턴 시각 — 에이전트가 남은 시간을 셀 수 있게(사전 prompt.turn_clock) */
export function turnClock(start: Date, timeoutMs: number, lang?: string): string {
  const hm = (d: Date) => d.toTimeString().slice(0, 5);
  return '\n\n' + t(lang, 'prompt.turn_clock', { start: hm(start), min: Math.round(timeoutMs / 60000), end: hm(new Date(start.getTime() + timeoutMs)) });
}

const isTimeout = (e: unknown) => /^timeout \d+ms$/.test((e as Error)?.message ?? '');

export function makeClaudeRunner(o: ClaudeRunnerOptions): RunTurn {
  const book = loadBook(o.costFile);
  const refsSeen = new Map<string, Set<string>>(); // 세션 → 이미 실은 노트 판
  return async (req: TurnRequest) => {
    let extra = o.attachDir ? await stageAttachments(req, o.attachDir) : '';
    const uuid = sessionUuid(req.sessionKey);
    const resume = fs.existsSync(sessionFile(o.configDir, o.cwd, uuid));
    // 실은 판은 턴이 끝난 뒤에만 «실었음»으로 적는다 — 실패한 턴은 세션에 안 남았을 수 있다. 새 세션이면 처음부터
    const seen = new Set(resume ? refsSeen.get(uuid) : []);
    const refs = o.refs ? resolveRefs((req.tagTexts ?? req.texts ?? [req.prompt]).join('\n'), o.refs, seen) : null;
    if (refs) extra += refs.block;
    extra += turnClock(new Date(), o.timeoutMs, req.lang);
    let r: TurnResult;
    try {
      r = await runOnce(o, { ...req, prompt: req.prompt + extra }, uuid, resume);
    } catch (e) {
      if (!isTimeout(e) || !o.wrapUpMs || req.signal.aborted || !fs.existsSync(sessionFile(o.configDir, o.cwd, uuid))) throw e;
      req.onProgress?.(t(req.lang, 'progress.wrap_up'));
      try {
        r = await runOnce({ ...o, timeoutMs: o.wrapUpMs }, { ...req, prompt: wrapUpPrompt(o.timeoutMs, o.wrapUpMs, req.lang) }, uuid, true);
      } catch (e2) {
        throw new Error(`${(e as Error).message} · 마무리 턴도 실패: ${(e2 as Error).message}`);
      }
      r.extra = { ...r.extra, timed_out: true, wrap_up: true };
      if (r.aborted) return r;
    }
    if (refs && !r.aborted) {
      refsSeen.delete(uuid);
      refsSeen.set(uuid, seen);
      for (const k of [...refsSeen.keys()].slice(0, Math.max(0, refsSeen.size - 200))) refsSeen.delete(k);
    }
    if (refs && (refs.refs.length || refs.unmatched.length)) r.extra = { ...r.extra, refs: refs.refs, refs_unmatched: refs.unmatched.slice(0, 20) };
    if (r.extra && 'cost_total_usd' in r.extra) {
      r.extra.cost_usd = costDelta(book, uuid, resume, (r.extra.cost_total_usd as number | null) ?? null);
      if (o.costFile)
        try {
          fs.mkdirSync(path.dirname(o.costFile), { recursive: true, mode: 0o700 });
          fs.writeFileSync(o.costFile, JSON.stringify(book), { mode: 0o600 });
        } catch {}
    }
    return r;
  };
}

function runOnce(o: ClaudeRunnerOptions, req: TurnRequest, uuid: string, resume: boolean): Promise<TurnResult> {
  return new Promise<TurnResult>((resolve, reject) => {
    const base = typeof o.appendSystemPrompt === 'function' ? o.appendSystemPrompt(req.lang) : o.appendSystemPrompt;
    // 고정 규약은 턴 글 대신 시스템 프롬프트로(마스터 #1919) — 대화 기록에 턴마다 쌓이지 않는다
    const append = req.rules ? [base.trim(), req.rules.text].filter(Boolean).join('\n') : base;
    let mcpConfig: string | undefined;
    try {
      if (o.mcp) mcpConfig = writeMcpConfig(o.mcp, req.runId);
    } catch {
      mcpConfig = undefined; // 못 쓰면 MCP 없이 돈다(bs-ask 로 묻는다)
    }
    // 가드를 켰는데 설정 파일을 못 쓰면 가드 없이 돌지 않는다 — 실행을 실패로 낸다
    let settings: string | undefined;
    if (o.guard)
      try {
        settings = writeGuardSettings(o.guard, req.runId);
      } catch (e) {
        if (mcpConfig) fs.rmSync(mcpConfig, { force: true });
        return reject(new Error(`가드 설정 파일을 못 씀: ${(e as Error).message}`));
      }
    const dropMcp = () => {
      if (mcpConfig) fs.rmSync(mcpConfig, { force: true });
      if (settings) fs.rmSync(settings, { force: true });
    };
    const child = spawn(o.bin, buildArgs({ ...o, model: req.model || o.model, appendSystemPrompt: append, mcpConfig, settings }, uuid, resume), {
      cwd: o.cwd,
      env: { ...(o.env ?? process.env), ...(req.threadId ? { BRAINSTORM_THREAD_ID: req.threadId } : {}), BRAINSTORM_RUN_ID: req.runId },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true, // 프로세스 그룹째로 끊는다(도구가 띄운 자식까지)
    });
    let out = '';
    let err = '';
    let aborted = false;
    let timedOut = false;
    let pending = '';
    child.stdout.on('data', (d) => {
      out += d;
      if (!req.onProgress) return;
      pending += d;
      let i: number;
      while ((i = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, i);
        pending = pending.slice(i + 1);
        try {
          const note = progressOf(JSON.parse(line), req.lang);
          if (note) req.onProgress(note);
        } catch {}
      }
    });
    child.stderr.on('data', (d) => (err += d));
    const kill = () => {
      aborted = true;
      try {
        process.kill(-child.pid!, 'SIGTERM');
      } catch {}
      setTimeout(() => {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {}
      }, 5000).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, o.timeoutMs);
    if (req.signal.aborted) kill();
    else req.signal.addEventListener('abort', kill, { once: true });
    child.on('error', (e) => {
      dropMcp();
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      dropMcp();
      req.signal.removeEventListener('abort', kill);
      if (timedOut) return reject(new Error(`timeout ${o.timeoutMs}ms`));
      if (aborted) return resolve({ text: '', aborted: true });
      try {
        const r = parseResult(out);
        return resolve(r);
      } catch (e) {
        const tail = (err.trim() || out.trim()).split('\n').slice(-3).join(' ').slice(0, 300);
        reject(new Error(`claude rc=${code} ${(e as Error).message}${tail ? ` · ${tail}` : ''}`));
      }
    });
    child.stdin.end(req.prompt);
  });
}
