// 공식 / 커스텀 모듈 가르기(마스터 #3032 · docs/MODULES.md 8절).
//   커스텀 = src/custom/<id>/ · 매니페스트 kind 'custom' + visibility · BRAINSTORM_CUSTOM_MODULES 가 허용해야 존재가 보인다
//   (목록·관리 화면·CLI·설치·경로·화면 조각) · BRAINSTORM_MODULES=all 에 안 들어간다 · 등록부는 폴더 탐색(공개본에 private 폴더가 없어도 돈다)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { CUSTOM_IDS, CUSTOM_REGISTRY, discoverCustom, KNOWN_MODULES, parseCustomModules, parseModules, REGISTRY, visibleRegistry } from '../src/modules.js';
import { setup } from './helpers.js';

const here = path.dirname(new URL(import.meta.url).pathname);
const cli = path.resolve(here, '../src/cli.js');

/** 임시 커스텀 폴더 — {id: index.js 본문} */
function customDir(mods: Record<string, string>): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-custom-'));
  fs.writeFileSync(path.join(d, 'package.json'), '{"type":"module"}');
  for (const [id, src] of Object.entries(mods)) {
    fs.mkdirSync(path.join(d, id));
    fs.writeFileSync(path.join(d, id, 'index.js'), src);
  }
  return d;
}
const mod = (id: string, extra = "visibility: 'private'") =>
  `export const m = { id: '${id}', manifest: { version: '1.0.0', name: 'mod.${id}.name', description: 'mod.${id}.desc', kind: 'custom', ${extra} } };\n`;

describe('커스텀 모듈 — 등록부', () => {
  test('이 빌드의 커스텀: guestreq · notice(둘 다 public) — 공식 이름과 안 겹침', () => {
    assert.deepEqual([...CUSTOM_IDS], ['guestreq', 'notice']);
    for (const m of CUSTOM_REGISTRY) {
      assert.equal(m.manifest.kind, 'custom');
      assert.equal(m.manifest.visibility, 'public');
      assert.ok(!(KNOWN_MODULES as readonly string[]).includes(m.id));
    }
    for (const m of REGISTRY) assert.notEqual(m.manifest.kind, 'custom');
  });

  test('폴더 탐색 — 없는 폴더는 빈 목록 · index.js 없는 폴더는 건너뜀 · id·kind·visibility 검사', async () => {
    assert.deepEqual(await discoverCustom(path.join(os.tmpdir(), 'bs-no-such-custom-dir')), []);
    const ok = customDir({ zeta: mod('zeta'), alpha: mod('alpha', "visibility: 'public'") });
    fs.mkdirSync(path.join(ok, 'empty'));
    const found = await discoverCustom(ok);
    assert.deepEqual(found.map((m) => m.id), ['alpha', 'zeta']);
    assert.equal(found[1].manifest.visibility, 'private');
    await assert.rejects(discoverCustom(customDir({ x: mod('y') })), /폴더 이름과 다름/);
    await assert.rejects(discoverCustom(customDir({ x: mod('x', '') })), /visibility/);
    await assert.rejects(discoverCustom(customDir({ face: mod('face') })), /공식 모듈 이름과 겹침/);
    await assert.rejects(discoverCustom(customDir({ x: "export const m = { id: 'x', manifest: { version: '1', name: 'a', description: 'b' } };\n" })), /kind 'custom'/);
  });

  test('BRAINSTORM_CUSTOM_MODULES 읽기 — 빔 · 목록 · 모르는 이름은 시작을 멈춤', () => {
    assert.deepEqual(parseCustomModules(undefined), []);
    assert.deepEqual(parseCustomModules(' guestreq , guestreq'), ['guestreq']);
    assert.throws(() => parseCustomModules('guestreqq'), /모르는 커스텀 모듈 guestreqq/);
    assert.throws(() => parseCustomModules('face'), /모르는 커스텀 모듈 face/);
  });

  test('all 은 공식 전부 — 커스텀은 이름을 적어야 들어간다', () => {
    assert.deepEqual(parseModules('all'), [...KNOWN_MODULES]);
    for (const id of CUSTOM_IDS) assert.ok(!parseModules('all').includes(id));
    assert.deepEqual(parseModules('all,guestreq'), [...KNOWN_MODULES, 'guestreq']);
    assert.deepEqual(parseModules('guestreq,face'), ['guestreq', 'face']);
  });

  test('보이는 등록부 = 공식 + 허용된 커스텀', () => {
    assert.deepEqual(visibleRegistry([]).map((m) => m.id), [...KNOWN_MODULES]);
    assert.deepEqual(visibleRegistry(['guestreq']).map((m) => m.id), [...KNOWN_MODULES, 'guestreq']);
    assert.deepEqual(visibleRegistry(['notice', 'guestreq']).map((m) => m.id), [...KNOWN_MODULES, 'guestreq', 'notice']);
    assert.deepEqual(parseModules('all,notice'), [...KNOWN_MODULES, 'notice']);
  });
});

describe('커스텀 모듈 — 허용 목록이 없으면 안 보인다', () => {
  test('목록·설치·경로·화면 조각 — 이름을 env 에 적어도(BRAINSTORM_MODULES) 안 붙는다', async () => {
    const c = await setup({ modules: ['guestreq', 'notice'] });
    try {
      const ids = (await c.master('GET', '/api/modules')).json.modules.map((m: { id: string }) => m.id);
      assert.deepEqual(ids, [...KNOWN_MODULES]);
      for (const id of ['guestreq', 'notice']) {
        const r = await c.master('POST', `/api/modules/${id}/install`);
        assert.equal(r.status, 404);
        assert.equal(r.json.error, 'unknown_module');
        assert.equal((await fetch(`${c.base}/modules/${id}/`)).status, 404);
      }
      assert.equal((await c.master('GET', '/api/guest-requests')).status, 404);
      assert.equal((await c.master('GET', '/api/notices')).status, 404);
      assert.deepEqual((await (await fetch(`${c.base}/modules/`)).json()).modules, []);
      assert.ok(!(await c.master('GET', '/api/me')).json.modules.includes('guestreq'));
    } finally {
      await c.close();
    }
  });

  test('허용하면 꺼진 채 «커스텀» 카드로 보이고(kind·visibility·labels) 설치하면 붙는다', async () => {
    const c = await setup({ customModules: ['guestreq'] });
    try {
      const mods = (await c.master('GET', '/api/modules')).json.modules;
      assert.deepEqual(mods.map((m: { id: string }) => m.id), [...KNOWN_MODULES, 'guestreq']);
      for (const m of mods.slice(0, KNOWN_MODULES.length)) {
        assert.equal(m.kind, 'official');
        assert.equal(m.visibility, undefined);
      }
      const n = mods.at(-1);
      assert.equal(n.kind, 'custom');
      assert.equal(n.visibility, 'public');
      assert.equal(n.installed, false);
      assert.equal(n.labels.ko.name, '손님 요청함');
      assert.equal(n.labels.en.name, 'Guest requests');
      assert.equal((await c.master('POST', '/api/modules/guestreq/install')).status, 200);
      assert.equal((await c.master('GET', '/api/guest-requests')).status, 200);
      assert.ok((await c.master('GET', '/api/me')).json.modules.includes('guestreq'));
    } finally {
      await c.close();
    }
  });

  test('CLI modules list|install 도 허용 목록을 따른다', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-cli-custom-'));
    const run = (env: Record<string, string>, ...a: string[]) =>
      spawnSync('node', [cli, 'modules', ...a], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', BRAINSTORM_DATA_DIR: dataDir, ...env } });
    const hidden = run({}, 'list');
    assert.equal(hidden.status, 0, hidden.stderr);
    assert.deepEqual(JSON.parse(hidden.stdout).map((m: { id: string }) => m.id), [...KNOWN_MODULES]);
    const bad = run({}, 'install', 'guestreq');
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /모르는 모듈 guestreq/);
    const shown = run({ BRAINSTORM_CUSTOM_MODULES: 'guestreq' }, 'list');
    const last = JSON.parse(shown.stdout).at(-1);
    assert.deepEqual([last.id, last.kind, last.visibility, last.installed], ['guestreq', 'custom', 'public', false]);
    assert.equal(run({ BRAINSTORM_CUSTOM_MODULES: 'guestreq' }, 'install', 'guestreq').status, 0);
    assert.equal(JSON.parse(run({ BRAINSTORM_CUSTOM_MODULES: 'guestreq' }, 'list').stdout).at(-1).installed, true);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});
