#!/usr/bin/env node
// A2A 어댑터 · 게이트웨이 — brainStorm 에이전트 참여자를 A2A(Agent2Agent) v1.0 에이전트에 붙인다(마스터 #2297 · 게이트웨이 v0.57.0 마스터 #2493 · docs/A2A.md).
//
//   node dist/adapter/a2a-adapter.js [run|check]      — 설정은 --help
//
// 하는 일: 시작 때 상대마다 Agent Card 를 한 번 받아 접속 자리(카드에 적힌 것만 · JSONRPC 우선 → HTTP+JSON)를 고르고 카드의 설명·skills 를 자기소개로 올린다.
// 그 뒤 참여자마다 claim → ACK → start → SendStreamingMessage(SSE) 또는 SendMessage+GetTask → complete / fail.
// A2A_AGENTS_FILE 이 있으면 한 프로세스가 여러 참여자(= 여러 상대)를 맡는다 — 상대(카드 주소)마다 연결 풀 하나, 참여자마다 작업자 하나.
// 바깥 에이전트끼리는 직접 잇지 않는다 — 모두 brainStorm 을 거친다(연결 수 = 상대 수).
// 프로토콜 규칙(ACK·재실행 금지·취소 확인·완료 우선)은 openclaw-channel 작업자 그대로 — 실행기만 A2A 다(adapter/a2a/runner.ts).
import { ConfigError, HELP, type A2AAdapterConfig } from './a2a/config.js';
import { loadGatewayConfig } from './a2a/gateway.js';
import { connectA2A, PartnerPool, syncCard, type A2AConnection } from './a2a/setup.js';
import { redactSecrets } from './openai/mapping.js';

const ts = () => new Date().toISOString();
const mkLog = (tag: string) => ({
  info: (m: string) => console.log(ts(), tag, m),
  warn: (m: string) => console.warn(ts(), tag, 'WARN', m),
  error: (m: string) => console.error(ts(), tag, 'ERROR', m),
});

type Started = { cfg: A2AAdapterConfig; conn: A2AConnection; tag: string };

async function start(cfg: A2AAdapterConfig, pool: PartnerPool, cmd: string): Promise<{ ok: Started } | { code: number; msg: string }> {
  const tag = cfg.participant ? `[${cfg.participant}]` : '';
  const log = mkLog(tag);
  const hide = (s: string) => redactSecrets(s, cfg.secrets);
  let conn: A2AConnection;
  try {
    conn = await connectA2A(cfg, log, undefined, { pool });
  } catch (e) {
    return { code: 3, msg: `A2A: ${hide((e as Error).message)}` };
  }
  log.info(
    `A2A: card=«${conn.card.name}»${conn.card.version ? `@${conn.card.version}` : ''} binding=${conn.binding} endpoint=${conn.endpoint} stream=${conn.stream} skills=${conn.card.skills?.length ?? 0} auth=${Object.keys(cfg.authHeaders).join(',') || '-'} private=${conn.partner.policy.allowPrivate} allow_hosts=${cfg.allowHosts.join(',') || '-'}`,
  );
  let me;
  try {
    me = await conn.worker.whoami();
  } catch (e) {
    const msg = hide((e as Error).message);
    return { code: /HTTP 40[13]/.test(msg) ? 4 : 1, msg: `brainStorm 신원 확인 실패: ${msg}` };
  }
  if (me.kind !== 'agent') return { code: 2, msg: `토큰이 에이전트가 아니다(participant=${me.id} kind=${me.kind})` };
  if (cfg.participant && me.id !== cfg.participant) return { code: 2, msg: `토큰의 참여자(${me.id})가 설정의 participant(${cfg.participant})와 다르다` };
  log.info(`brainStorm: participant=${me.id} worker=${cfg.worker}`);
  if (cmd === 'run' && cfg.syncCard) log.info(`자기소개 ← 카드: ${await syncCard(conn, me, log)}`);
  return { ok: { cfg, conn, tag } };
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(HELP);
    return 0;
  }
  const cmd = args[0] ?? 'run';
  if (cmd !== 'run' && cmd !== 'check') {
    console.error(HELP);
    return 2;
  }
  let cfgs: A2AAdapterConfig[];
  try {
    cfgs = loadGatewayConfig(process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      mkLog('').error(`설정: ${e.message}`);
      return 2;
    }
    throw e;
  }
  const pool = new PartnerPool();
  const results = await Promise.all(cfgs.map((c) => start(c, pool, cmd)));
  const failed: { cfg: A2AAdapterConfig; code: number }[] = [];
  const ok: Started[] = [];
  results.forEach((r, i) => {
    if ('ok' in r) ok.push(r.ok);
    else {
      mkLog(cfgs[i].participant ? `[${cfgs[i].participant}]` : '').error(r.msg);
      failed.push({ cfg: cfgs[i], code: r.code });
    }
  });
  if (cfgs.length > 1) mkLog('').info(`게이트웨이: 참여자 ${cfgs.length} · 성공 ${ok.length} · 실패 ${failed.length} · 상대(연결 풀) ${(await pool.partners()).length}`);
  if (cmd === 'check' || !ok.length) {
    pool.close();
    return failed.length ? failed[0].code : 0;
  }

  const ac = new AbortController();
  for (const sig of ['SIGTERM', 'SIGINT'] as const)
    process.once(sig, () => {
      mkLog('').info(`${sig} — 도는 턴이 있으면 상대 작업을 취소하고 멈춘다`);
      ac.abort();
    });
  const loops = ok.map((s) => s.conn.worker.loop(ac.signal));
  // 시작 때 못 붙은 항목은 물러서며(1분 → 최대 15분) 다시 붙는다 — 한 상대가 죽어도 나머지는 돈다
  for (const f of failed.filter((x) => x.code !== 2)) {
    loops.push(
      (async () => {
        let wait = 60_000;
        while (!ac.signal.aborted) {
          await new Promise<void>((r) => {
            const t = setTimeout(r, wait);
            ac.signal.addEventListener('abort', () => (clearTimeout(t), r()), { once: true });
          });
          if (ac.signal.aborted) return;
          const r = await start(f.cfg, pool, 'run');
          if ('ok' in r) return r.ok.conn.worker.loop(ac.signal);
          mkLog(f.cfg.participant ? `[${f.cfg.participant}]` : '').warn(`다시 붙기 실패: ${r.msg}`);
          wait = Math.min(wait * 2, 900_000);
        }
      })(),
    );
  }
  await Promise.all(loops);
  pool.close();
  return ac.signal.aborted ? 0 : 4;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(ts(), 'ERROR', String((e as Error)?.stack ?? e));
    process.exit(1);
  },
);
