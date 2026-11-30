// 서버 판 표시(마스터 #2269): /healthz 의 version · commit 과 /api/me 의 server_version · server_commit 이 package.json 판·빌드 해시와 같다
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { setup, type Ctx } from './helpers.js';

describe('서버 판', () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await setup();
  });
  after(async () => ctx.close());

  test('/healthz version = package.json · /api/me server_version 같음 · commit 은 빌드 해시 또는 null', async () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    const info = JSON.parse(fs.readFileSync(new URL('../build-info.json', import.meta.url), 'utf8'));
    const h = await (await fetch(`${ctx.base}/healthz`)).json();
    assert.equal(h.ok, true);
    assert.equal(h.version, pkg.version);
    assert.match(h.version, /^\d+\.\d+\.\d+/);
    assert.equal(h.commit, info.commit);
    if (h.commit !== null) assert.match(h.commit, /^[0-9a-f]{4,40}$/);
    const me = (await ctx.master('GET', '/api/me')).json;
    assert.equal(me.server_version, pkg.version);
    assert.equal(me.server_commit, h.commit);
  });
});
