// deploy/bin/brainstorm-user — 계정별 인스턴스 설정(마스터 #2900). 시스템 명령은 BSU_DRY=1 로 끄고 설정 파일·포트·검사만 본다.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { normBasePath } from '../src/config.js';

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const BIN = path.join(repoRoot, 'deploy/bin/brainstorm-user');
const UNIT = fs.readFileSync(path.join(repoRoot, 'deploy/systemd/brainstorm-user@.service'), 'utf8');

describe('brainstorm-user (BSU_DRY)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsu-'));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH!, BSU_DRY: '1', BSU_ETC: path.join(root, 'etc'), BSU_DATA: path.join(root, 'data'), BSU_PORT_MIN: '8101', BSU_PORT_MAX: '8103', BSU_DEFAULTS: path.join(root, 'none.env') };
  const run = (...a: string[]) => spawnSync('/bin/bash', [BIN, ...a], { encoding: 'utf8', env });
  const envOf = (slug: string) =>
    Object.fromEntries(
      fs
        .readFileSync(path.join(env.BSU_ETC, `${slug}.env`), 'utf8')
        .split('\n')
        .filter((l) => /^[A-Z_]+=/.test(l))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );

  test('up — 설정 파일: 기준 경로 · 루프백 포트 · 주인 머리 · Secure 쿠키 · 루프백만 믿음', () => {
    const r = run('up', 'alice', '--owner', 'uid-a', '--name', '앨리스');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /up alice port=8101/);
    const e = envOf('alice');
    assert.equal(e.BRAINSTORM_BASE_PATH, '/alice');
    assert.equal(normBasePath(e.BRAINSTORM_BASE_PATH), '/alice');
    assert.equal(e.BRAINSTORM_LISTEN, '127.0.0.1:8101');
    assert.equal(e.BRAINSTORM_DATA_DIR, path.join(env.BSU_DATA, 'alice'));
    assert.equal(e.BRAINSTORM_PROXY_AUTH_HEADER, 'x-bs-user');
    assert.equal(e.BRAINSTORM_PROXY_AUTH_USER, 'uid-a');
    assert.equal(e.BRAINSTORM_SECURE_COOKIE, 'always');
    assert.equal(e.BRAINSTORM_TRUSTED_PROXIES, '127.0.0.1');
    assert.equal(e.BRAINSTORM_ORIGINS, 'https://bs.jslee7518.com');
    assert.equal(e.BRAINSTORM_MASTER_NAME, '"앨리스"');
    assert.equal(e.BRAINSTORM_MODULES, '');
    assert.equal(fs.statSync(path.join(env.BSU_ETC, 'alice.env')).mode & 0o777, 0o640);
  });
  test('포트는 빈 것을 차례로 · 다시 up 해도 안 바뀜 · 다 차면 거절', () => {
    assert.match(run('up', 'bob', '--owner', 'uid-b').stdout, /port=8102/);
    assert.match(run('up', 'alice', '--owner', 'uid-a', '--name', '새이름').stdout, /port=8101/);
    assert.equal(envOf('alice').BRAINSTORM_MASTER_NAME, '"새이름"');
    assert.match(run('up', 'carol', '--owner', 'uid-c').stdout, /port=8103/);
    const full = run('up', 'dave', '--owner', 'uid-d');
    assert.equal(full.status, 5);
    assert.match(full.stderr, /빈 포트가 없다/);
  });
  test('주인이 다른 자리는 안 바꾼다(남의 경로를 가로채지 않음)', () => {
    const r = run('up', 'alice', '--owner', 'uid-mallory');
    assert.equal(r.status, 4);
    assert.equal(envOf('alice').BRAINSTORM_PROXY_AUTH_USER, 'uid-a');
  });
  test('slug·주인·이름 검사 — 경로 안전 글자만 · 설정 파일에 줄·따옴표·$ 가 못 들어감', () => {
    for (const bad of ['', 'Alice', 'a_b', '-a', 'a-', 'a--b', '../x', 'a/b', 'a'.repeat(29), 'al ice', '한글'])
      assert.equal(run('up', bad, '--owner', 'u').status, 2, `slug ${bad}`);
    for (const bad of ['', 'a b', 'a\nBRAINSTORM_BASE_PATH=/x', '"x"', '$(id)'])
      assert.equal(run('up', 'eve', '--owner', bad).status, 2, `owner ${JSON.stringify(bad)}`);
    assert.equal(fs.existsSync(path.join(env.BSU_ETC, 'eve.env')), false);
    const ok = run('up', 'e2', '--owner', 'uid-e2', '--name', 'x"\n$(id)`y\\z');
    assert.equal(ok.status, 5); // 포트가 다 찼다 — 이름 다듬기는 bob 으로 다시 본다
    assert.equal(run('up', 'bob', '--owner', 'uid-b', '--name', 'x"\nBRAINSTORM_BASE_PATH=/x $(id)`y\\z').status, 0);
    const e = envOf('bob');
    assert.equal(e.BRAINSTORM_BASE_PATH, '/bob');
    assert.equal(e.BRAINSTORM_MASTER_NAME, '"xBRAINSTORM_BASE_PATH=/x (id)yz"');
  });
  test('down · status --json', () => {
    assert.equal(run('down', 'zed').status, 3);
    assert.equal(run('down', 'carol').status, 0);
    const s = run('status', '--json');
    assert.equal(s.status, 0, s.stderr);
    const j = JSON.parse(s.stdout);
    assert.deepEqual(
      j.instances.map((x: any) => [x.slug, x.path, x.port, x.owner]),
      [
        ['alice', '/alice/', 8101, 'uid-a'],
        ['bob', '/bob/', 8102, 'uid-b'],
        ['carol', '/carol/', 8103, 'uid-c'],
      ],
    );
    assert.equal(JSON.parse(spawnSync('/bin/bash', [BIN, 'status', '--json'], { encoding: 'utf8', env: { ...env, BSU_ETC: path.join(root, 'empty') } }).stdout).instances.length, 0);
  });
  test('공통 기본값 — 커스텀 허용 목록·공지(subscribe·피드·키 파일)를 적는다 · 없으면 subscribe 와 빈 값 · 글자 검사(마스터 #3032)', () => {
    const e0 = envOf('alice');
    assert.deepEqual([e0.BRAINSTORM_CUSTOM_MODULES, e0.BRAINSTORM_NOTICE_ROLE, e0.BRAINSTORM_NOTICE_FEED, e0.BRAINSTORM_NOTICE_KEY_FILE], ['', 'subscribe', '', '']);
    const defs = path.join(root, 'users.env');
    const withDefs = (...a: string[]) => spawnSync('/bin/bash', [BIN, ...a], { encoding: 'utf8', env: { ...env, BSU_DEFAULTS: defs } });
    fs.writeFileSync(defs, 'BSU_MODULES=all,notice\nBSU_CUSTOM_MODULES=notice\nBSU_NOTICE_FEED=http://127.0.0.1:8100/api/notices/feed\nBSU_NOTICE_KEY_FILE=/etc/brainstorm/notice.key\n');
    assert.equal(withDefs('up', 'alice', '--owner', 'uid-a').status, 0);
    const e = envOf('alice');
    assert.deepEqual(
      [e.BRAINSTORM_MODULES, e.BRAINSTORM_CUSTOM_MODULES, e.BRAINSTORM_NOTICE_ROLE, e.BRAINSTORM_NOTICE_FEED, e.BRAINSTORM_NOTICE_KEY_FILE],
      ['all,notice', 'notice', 'subscribe', 'http://127.0.0.1:8100/api/notices/feed', '/etc/brainstorm/notice.key'],
    );
    for (const bad of ['BSU_CUSTOM_MODULES=notice $(id)', 'BSU_NOTICE_ROLE=both', 'BSU_NOTICE_FEED=file:///etc/passwd', 'BSU_NOTICE_KEY_FILE=rel/key', 'BSU_MODULES=all"x'])
      fs.writeFileSync(defs, bad + '\n'), assert.equal(withDefs('up', 'alice', '--owner', 'uid-a').status, 2, bad);
    assert.equal(envOf('alice').BRAINSTORM_CUSTOM_MODULES, 'notice', '거절되면 설정 파일은 그대로');
  });
});

describe('brainstorm-user@.service — 계정마다 따로 · 상한', () => {
  test('자기 계정 · 자기 데이터 폴더만 쓰기 · 메모리·CPU·작업 수 상한', () => {
    for (const l of ['User=bsu-%i', 'Group=bsu-%i', 'EnvironmentFile=/etc/brainstorm/users/%i.env', 'ReadWritePaths=/var/lib/brainstorm-users/%i', 'ProtectSystem=strict', 'ProtectHome=yes', 'NoNewPrivileges=yes', 'MemoryMax=256M', 'CPUQuota=50%', 'TasksMax=64'])
      assert.ok(UNIT.split('\n').includes(l), l);
  });
});
