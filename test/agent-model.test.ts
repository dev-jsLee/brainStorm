// 에이전트별 모델(2026-11-04 마스터 «브레인스톰에서도 각 에이전트의 모델을 변경할 수 있는 기능»)
//   meta 'agent_model:<id>' · PUT /api/agents/:id/model(마스터만) · claim.model · 연결 화면 model/last_model · 감사 agents.model
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cliVersionReader, parseCliVersion } from '../adapter/cli-version.js';
import { VENDORS, recommendedFor, vendorOf, versionAtLeast } from '../src/models.js';
import { newThread, post, setup, type Ctx } from './helpers.js';

describe('에이전트별 모델', () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await setup();
  });
  after(async () => ctx.close());

  test('권한·검사: 에이전트는 403 · 없는 에이전트 404 · 사람 404 · 이상한 이름 400', async () => {
    assert.equal((await ctx.agent('alpha', 'PUT', '/api/agents/alpha/model', { model: 'opus' })).status, 403);
    assert.equal((await ctx.master('PUT', '/api/agents/nobody/model', { model: 'opus' })).status, 404);
    assert.equal((await ctx.master('PUT', '/api/agents/master/model', { model: 'opus' })).status, 404);
    for (const bad of ['a b', '--resume', 'x;rm', 'x'.repeat(101), 12])
      assert.equal((await ctx.master('PUT', '/api/agents/alpha/model', { model: bad })).status, 400, String(bad));
  });

  test('정하면 claim 에 실리고 연결 화면에 보임 · 다른 에이전트는 null · 비우면 null', async () => {
    const r = await ctx.master('PUT', '/api/agents/alpha/model', { model: ' claude-opus-5-5[1m] ' });
    assert.equal(r.status, 200);
    assert.equal(r.json.model, 'claude-opus-5-5[1m]');
    const th = await newThread(ctx, '모델', 'alpha', ['beta']);
    await post(ctx, th, '안녕', { recipients: ['alpha', 'beta'] });
    const ca = (await ctx.agent('alpha', 'POST', '/api/adapter/claim', {})).json.claim;
    assert.equal(ca.model, 'claude-opus-5-5[1m]');
    const cb = (await ctx.agent('beta', 'POST', '/api/adapter/claim', {})).json.claim;
    assert.equal(cb.model, null);
    const conn = (await ctx.master('GET', '/api/connections')).json.agents;
    assert.equal(conn.find((a: any) => a.id === 'alpha').model, 'claude-opus-5-5[1m]');
    assert.equal(conn.find((a: any) => a.id === 'beta').model, null);
    assert.equal((await ctx.master('PUT', '/api/agents/alpha/model', { model: '' })).json.model, null);
    assert.equal((await ctx.master('GET', '/api/connections')).json.agents.find((a: any) => a.id === 'alpha').model, null);
  });

  test('벤더 기본값: 안 고르면 null · 권장을 고르면 그 벤더 에이전트에만 실림 · 에이전트별 모델이 먼저 · 직접 입력 · 끄기', async () => {
    const put = (v: string, model: unknown) => ctx.master('PUT', `/api/settings/vendor-models/${v}`, { model });
    assert.equal((await ctx.agent('alpha', 'PUT', '/api/settings/vendor-models/openai', { model: 'x' })).status, 403);
    assert.equal((await put('nobody', 'x')).status, 404);
    assert.equal((await put('openai', '--resume')).status, 400);
    const th = await newThread(ctx, '벤더', 'alpha', ['beta']);
    // 한 번 돌아야 벤더를 안다 — alpha = codex-cli(openai) · beta = openai-compat 의 로컬 모델(벤더 모름)
    const turn = async (id: string, runtime: string, model: string, cli: Record<string, unknown> = {}) => {
      await post(ctx, th, '한 턴', { recipients: [id] });
      const c = (await ctx.agent(id, 'POST', '/api/adapter/claim', cli)).json.claim;
      const run_token = c.run.run_token;
      assert.equal((await ctx.agent(id, 'POST', `/api/adapter/runs/${c.run.id}/start`, { run_token, runtime, model })).status, 200);
      assert.equal((await ctx.agent(id, 'POST', `/api/adapter/runs/${c.run.id}/complete`, { run_token, body: '답', runtime, model })).status, 200);
      return c.model;
    };
    const flush = async (id: string) => {
      for (;;) {
        const c = (await ctx.agent(id, 'POST', '/api/adapter/claim', {})).json.claim;
        if (!c || c.thread.id === th) break;
        await ctx.agent(id, 'POST', `/api/adapter/runs/${c.run.id}/start`, { run_token: c.run.run_token });
        await ctx.agent(id, 'POST', `/api/adapter/runs/${c.run.id}/complete`, { run_token: c.run.run_token, body: '답' });
      }
    };
    await flush('alpha');
    await flush('beta');
    assert.equal(await turn('alpha', 'codex-cli', 'gpt-old'), null);
    assert.equal(await turn('beta', 'openai-compat', 'gpt-oss-20b'), null);
    assert.equal(await turn('alpha', 'codex-cli', 'gpt-old'), null, '안 고르면 전과 같음');
    const v = (await put('openai', '@recommended')).json.vendor_model;
    assert.equal(v.setting, '@recommended');
    assert.equal(v.effective, v.recommended);
    // CLI 버전에 맞는 권장(마스터 #3418) — 버전을 안 알리는 옛 어댑터·너무 낡은 CLI 에는 안 싣는다
    const cx = (runtime_version: unknown) => ({ runtime: 'codex-cli', runtime_version });
    const card = async () => (await ctx.master('GET', '/api/connections')).json.agents.find((a: any) => a.id === 'alpha');
    assert.equal(await turn('alpha', 'codex-cli', 'gpt-old'), null, '버전을 안 알림');
    assert.equal(await turn('alpha', 'codex-cli', 'gpt-old', cx(null)), null, '버전을 못 읽음');
    assert.equal(await turn('alpha', 'codex-cli', 'gpt-old', cx('0.157.1')), null, '너무 낡음');
    assert.equal(await turn('alpha', 'codex-cli', 'gpt-old', cx('0.162.0')), 'gpt-6.1-sol');
    assert.deepEqual([(await card()).cli, (await card()).next_model], [{ runtime: 'codex-cli', version: '0.162.0' }, 'gpt-6.1-sol']);
    assert.equal(await turn('alpha', 'codex-cli', 'gpt-old', cx('0.179.0')), v.recommended, 'CLI 만 올려도 다음 claim 부터');
    assert.equal(await turn('alpha', 'codex-cli', 'gpt-old', cx('0.179.0; rm')), null, '이상한 버전 글은 모르는 것으로');
    await turn('alpha', 'codex-cli', 'gpt-old');
    assert.equal((await card()).cli, null, '옛 어댑터로 되돌아가면 지움');
    assert.equal(await turn('beta', 'openai-compat', 'gpt-oss-20b'), null, '로컬 모델에는 안 실림');
    await ctx.master('PUT', '/api/agents/alpha/model', { model: 'own-model' });
    assert.equal(await turn('alpha', 'codex-cli', 'gpt-old'), 'own-model');
    await ctx.master('PUT', '/api/agents/alpha/model', { model: null });
    assert.equal((await put('openai', 'my-gpt')).json.vendor_model.effective, 'my-gpt');
    assert.equal(await turn('alpha', 'codex-cli', 'gpt-old'), 'my-gpt');
    const conn = (await ctx.master('GET', '/api/connections')).json;
    assert.deepEqual(conn.vendor_models.map((x: any) => x.id), ['anthropic', 'openai', 'google']);
    assert.equal(conn.agents.find((a: any) => a.id === 'alpha').vendor, 'openai');
    assert.equal(conn.agents.find((a: any) => a.id === 'beta').vendor, null);
    assert.equal((await put('openai', null)).json.vendor_model.effective, null);
    assert.equal(await turn('alpha', 'codex-cli', 'gpt-old'), null);
    assert.equal(vendorOf('openai-compat', 'gemini-x'), 'google');
    assert.equal(vendorOf('openai-compat', 'gpt-6'), 'openai');
    assert.equal(vendorOf('claude-cli', null), 'anthropic');
    assert.equal(vendorOf('herdr', 'claude-x'), null);
  });

  test('버전 비교·권장 고르기: 경계 · 두 자리 수 · 시험판 · 버전을 안 가리는 벤더·런타임', () => {
    assert.ok(versionAtLeast('0.166.0', '0.166.0') && versionAtLeast('1.0.0', '0.166.0') && versionAtLeast('0.100.0', '0.99.9'));
    assert.ok(!versionAtLeast('0.165.9', '0.166.0') && !versionAtLeast('0.166.0-alpha.1', '0.166.0') && versionAtLeast('0.167.0-alpha.1', '0.166.0') && !versionAtLeast('x', '0.1.0'));
    const [anthropic, openai] = VENDORS;
    assert.deepEqual(['0.161.9', '0.162.0', '0.165.0', '0.166.0', null].map((v) => recommendedFor(openai, 'codex-cli', v)), [null, 'gpt-6.1-sol', 'gpt-6.1-sol', 'gpt-6.2-sol', null]);
    assert.equal(recommendedFor(openai, 'openai-compat', null), openai.model, 'API 로 붙으면 버전이 없다');
    assert.equal(recommendedFor(anthropic, 'claude-cli', null), anthropic.model);
    for (const v of VENDORS) if (v.cli) {
      assert.equal(v.cli.models[0].model, v.model, '맨 윗줄 = 권장값');
      for (let i = 1; i < v.cli.models.length; i++) assert.ok(versionAtLeast(v.cli.models[i - 1].min, v.cli.models[i].min), '높은 버전부터');
    }
  });

  test('CLI 버전 읽기: 두 CLI 의 출력 꼴 · CLI 만 갈아도 따라감 · 없는 실행 파일은 null', async () => {
    assert.equal(parseCliVersion('codex-cli 0.179.0\n'), '0.179.0');
    assert.equal(parseCliVersion('2.1.356 (Claude Code)\n'), '2.1.356');
    assert.equal(parseCliVersion('codex-cli 0.180.0-alpha.2'), '0.180.0-alpha.2');
    assert.equal(parseCliVersion('unknown'), null);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-cliver-'));
    const bin = path.join(dir, 'codex');
    const put = (v: string) => { fs.writeFileSync(bin + '.n', `#!/bin/sh\necho codex-cli ${v}\n`, { mode: 0o755 }); fs.renameSync(bin + '.n', bin); };
    put('0.162.0');
    const kept = cliVersionReader(bin);
    const fresh = cliVersionReader(bin, { ttlMs: 0 });
    assert.deepEqual([await kept(), await fresh()], ['0.162.0', '0.162.0']);
    put('0.179.0');
    assert.deepEqual([await kept(), await fresh()], ['0.162.0', '0.179.0'], 'ttl 안에는 기억 · 지나면 새로');
    assert.equal(await cliVersionReader(path.join(dir, 'none'))(), null);
    fs.rmSync(dir, { recursive: true });
  });

  test('감사: agents.model before/after', async () => {
    const audit = (await ctx.master('GET', '/api/audit?limit=200')).json;
    const rows: any[] = audit.rows ?? audit.entries ?? audit.audit ?? [];
    const m = rows.filter((r) => r.action === 'agents.model' && r.result === 'ok');
    assert.ok(m.length >= 2);
    assert.ok(rows.some((r) => r.action === 'agents.model' && r.result === 'denied'));
  });
});
